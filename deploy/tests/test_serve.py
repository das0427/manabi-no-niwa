# -*- coding: utf-8 -*-
"""serve.py: --self-test・--check-update・更新の仕組みが動かない置き場・読み込み失敗でも配信する（設計 5.1・5.8 節）"""
import errno
import functools
import http.client
import io
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
from http.server import SimpleHTTPRequestHandler
from unittest import mock

from helpers import (
    ZORIN,
    FakeGitHub,
    Release,
    SandboxCase,
    free_port,
    http_call,
    install_app,
    not_root,
    raw_http,
    remove_dir,
    tree,
    wait_until,
)
import serve
from mnwupdate import common

SERVE = os.path.join(ZORIN, "serve.py")
ENV = {"PYTHONIOENCODING": "utf-8", "PYTHONDONTWRITEBYTECODE": "1"}


class ServeCase(SandboxCase):
    def setUp(self):
        super().setUp()
        self.release = Release("2.1.0")
        install_app(self.data, self.release)
        self.script = os.path.join(self.app, "deploy", "zorin", "serve.py")
        self.logs = tempfile.mkdtemp(prefix="mnwlog-")
        self.addCleanup(remove_dir, self.logs)

    def run_script(self, script, *args, env=None):
        merged = dict(os.environ, **ENV, **(env or {}))
        done = subprocess.run(
            [sys.executable, "-B", script, *args],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=90,
            env=merged,
        )
        return done.returncode, done.stdout.decode("utf-8"), done.stderr.decode("utf-8")

    def start(self, script, *args, env=None):
        """serve.py を空きポートで起動して health が答えるまで待つ。-> (port, Popen, 標準エラーのパス)"""
        port = free_port()
        err_path = os.path.join(self.logs, "err%d.txt" % port)
        err = open(err_path, "wb")
        proc = subprocess.Popen(
            [sys.executable, "-B", script, "--port", str(port), *args],
            stdin=subprocess.DEVNULL,
            stdout=err,
            stderr=err,
            env=dict(os.environ, **ENV, **(env or {})),
        )

        def stop():
            if proc.poll() is None:
                proc.terminate()
            proc.wait(15)
            err.close()

        self.addCleanup(stop)

        def healthy():
            if proc.poll() is not None:
                raise AssertionError("serve.py が終了しました: %r" % open(err_path, encoding="utf-8").read())
            try:
                return http_call(port, "GET", "/__manabi/health", host="127.0.0.1:%d" % port)[0] == 200
            except OSError:
                return False

        wait_until(healthy, 20, message="serve.py の起動を待てません")
        return port, proc, err_path

    def update_status(self, port):
        status, headers, raw = http_call(port, "GET", "/__manabi/update/status", host="127.0.0.1:%d" % port)
        return status, json.loads(raw)

    def stderr_of(self, path):
        with open(path, encoding="utf-8") as f:
            return f.read()


class SelfTestTest(ServeCase):
    def test_good_place_passes_quietly_and_writes_nothing(self):
        before = tree(self.base)
        code, out, err = self.run_script(self.script, "--self-test")
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(tree(self.base), before)  # __pycache__ も作らない
        self.assertEqual(tree(self.home) | tree(self.config) | tree(self.state), set())

    def break_and_run(self, rel, new_text=None, expect=None):
        path = os.path.join(self.app, *rel.split("/"))
        if new_text is None:
            os.unlink(path)
        else:
            with open(path, "w", encoding="utf-8") as f:
                f.write(new_text)
        code, _, err = self.run_script(self.script, "--self-test")
        self.assertEqual(code, 1, err)
        if expect:
            self.assertIn(expect, err)

    def test_missing_files_fail(self):
        self.break_and_run("dist/sw.js", expect="sw.js")

    def test_missing_main_mark_fails(self):
        self.break_and_run("parts/main.json", expect="main.json")

    def test_broken_module_fails(self):
        self.break_and_run("deploy/zorin/mnwupdate/service.py", "raise RuntimeError('broken')\n", expect="mnwupdate")

    def test_mismatching_app_version_fails(self):
        self.break_and_run("dist/version.json", json.dumps({"version": "x", "appVersion": "9.9.9"}), expect="appVersion")

    def test_missing_pack_file_fails(self):
        self.break_and_run("dist/audio/g3-kokugo/q1.mp3", expect="g3-kokugo")

    def test_empty_directory_fails(self):
        empty = os.path.join(self.tmp, "empty")
        os.makedirs(empty)
        code, _, err = self.run_script(self.script, "--self-test", "--dir", empty)
        self.assertEqual(code, 1)
        self.assertIn("GET /", err)

    def test_failure_text_never_has_the_place_path(self):
        # 読み込めない原因の文（ImportError は置き場のフルパスを含む）に、パス・ログイン名が出ない（api-1）。
        # この出力が、更新の自己検査の失敗の説明（状態の窓口・保護者画面）になる
        api_py = os.path.join(self.app, "deploy", "zorin", "mnwupdate", "api.py")
        with open(api_py, "a", encoding="utf-8") as f:
            f.write("\nfrom .common import NO_SUCH_NAME_XYZ\n")
        code, _, err = self.run_script(self.script, "--self-test")
        self.assertEqual(code, 1, err)
        self.assertIn("NO_SUCH_NAME_XYZ", err)  # 原因は分かる
        self.assertNotIn(os.path.basename(self.tmp), err)
        self.assertNotIn(self.home, err)

    def test_failure_text_of_a_module_serve_does_not_import_has_no_path(self):
        # serve.py が最初に読み込まないモジュール（新しい版で増えたもの）の読み込み失敗も、パスを出さない（api-1）
        extra = os.path.join(self.app, "deploy", "zorin", "mnwupdate", "zz_extra.py")
        with open(extra, "w", encoding="utf-8") as f:
            f.write("from .common import NO_SUCH_NAME_XYZ\n")
        code, _, err = self.run_script(self.script, "--self-test")
        self.assertEqual(code, 1, err)
        self.assertIn("mnwupdate のモジュールを読み込めません", err)
        self.assertIn("NO_SUCH_NAME_XYZ", err)
        self.assertNotIn(os.path.basename(self.tmp), err)
        self.assertNotIn(self.home, err)

    def test_works_wherever_the_app_folder_is_called(self):
        moved = os.path.join(self.base, "app.next")
        os.rename(self.app, moved)
        code, _, err = self.run_script(os.path.join(moved, "deploy", "zorin", "serve.py"), "--self-test")
        self.assertEqual((code, err), (0, ""))


class BriefErrorTest(unittest.TestCase):
    """serve._brief_error: 例外の短い説明にパスを入れない（api-1）"""

    secret = "/home/taro-yamada/.local/share/manabi-no-niwa/app/dist/index.html"

    def test_os_error_is_the_errno_name_and_reason_only(self):
        text = serve._brief_error(FileNotFoundError(errno.ENOENT, "No such file or directory", self.secret))
        self.assertEqual(text, "FileNotFoundError: ENOENT: No such file or directory")
        self.assertEqual(serve._brief_error(OSError("odd")), "OSError: OSError: OSError")
        self.assertNotIn("taro", serve._brief_error(PermissionError(errno.EACCES, "Permission denied", self.secret)))

    def test_import_error_loses_the_module_path(self):
        for where in ("/home/taro-yamada/app/deploy/zorin/mnwupdate/common.py", "C:\\Users\\taro-yamada\\app\\common.py"):
            with self.subTest(where):
                text = serve._brief_error(ImportError("cannot import name 'x' from 'mnwupdate.common' (%s)" % where))
                self.assertEqual(text, "ImportError: cannot import name 'x' from 'mnwupdate.common'")
        self.assertEqual(serve._brief_error(ModuleNotFoundError("No module named 'tomllib'")), "ModuleNotFoundError: No module named 'tomllib'")

    def test_other_errors_keep_their_text(self):
        self.assertEqual(serve._brief_error(ValueError("bad value")), "ValueError: bad value")
        self.assertEqual(serve._brief_error(SyntaxError("invalid syntax")), "SyntaxError: invalid syntax")


class ReasonsTest(ServeCase):
    def assert_reason(self, reason, script=None, args=(), env=None):
        port, _proc, err = self.start(script or self.script, *args, env=env)
        status, body = self.update_status(port)
        self.assertEqual((status, body), (200, {"schema": 1, "supported": False, "reason": reason}))
        result = http_call(
            port, "POST", "/__manabi/update/check", {"Origin": "http://127.0.0.1:%d" % port, "Content-Type": "application/json"}, "{}", host="127.0.0.1:%d" % port
        )
        self.assertEqual(result[0], 404)
        self.assertEqual(json.loads(result[2])["error"]["code"], "unsupported")
        self.assertEqual(http_call(port, "GET", "/", host="127.0.0.1:%d" % port)[0], 200)  # 配信は続く
        return err

    def test_not_installed(self):
        err = self.assert_reason("not-installed", SERVE, ["--dir", os.path.join(self.app, "dist")])
        self.assertEqual(self.stderr_of(err), "")  # 静か

    def test_custom_dir(self):
        other = os.path.join(self.tmp, "other-dist")
        os.makedirs(other)
        with open(os.path.join(other, "index.html"), "w") as f:
            f.write("<html></html>")
        err = self.assert_reason("custom-dir", args=["--dir", other])
        self.assertEqual(self.stderr_of(err), "")

    @not_root
    def test_same_dir_given_explicitly_is_not_custom(self):
        port, _, _ = self.start(self.script, "--dir", os.path.join(self.app, "dist"))
        self.assertTrue(self.update_status(port)[1]["supported"])

    def test_no_parts(self):
        os.unlink(os.path.join(self.app, "parts", "main.json"))
        self.assertEqual(self.stderr_of(self.assert_reason("no-parts")), "")

    @not_root
    def test_bad_test_origin_stops_the_updater_but_not_the_serving(self):
        err = self.assert_reason("bad-test-origin", env={"MANABI_UPDATE_TEST_ORIGIN": "http://localhost:4801"})
        lines = [x for x in self.stderr_of(err).splitlines() if x.strip()]
        self.assertEqual(len(lines), 1)
        self.assertIn("MANABI_UPDATE_TEST_ORIGIN", lines[0])

    @not_root
    def test_test_origin_is_refused_on_the_production_port(self):
        # 本番の 8765 では、試験用の取得先が環境に残っていても使わない（8765 は試験で使わないので、判定だけを試す）
        dist = os.path.join(self.app, "dist")
        env = {"MANABI_UPDATE_TEST_ORIGIN": "http://127.0.0.1:4801"}
        self.assertEqual(common.detect_layout(self.script, dist, False, env, port=8765), (None, "bad-test-origin"))
        self.assertIsNotNone(common.detect_layout(self.script, dist, False, env, port=4901)[0])
        self.assertIsNotNone(common.detect_layout(self.script, dist, False, {}, port=8765)[0])

    @not_root
    def test_test_origin_is_announced_and_shown_in_the_status(self):
        port, _proc, err = self.start(self.script, env={"MANABI_UPDATE_TEST_ORIGIN": "http://127.0.0.1:4801"})
        status, body = self.update_status(port)
        self.assertEqual((status, body["supported"], body["testOrigin"]), (200, True, True))
        self.assertIn("http://127.0.0.1:4801", self.stderr_of(err))

    @not_root
    def test_a_second_server_of_the_same_place_does_not_use_the_updater(self):
        # 鍵（flock）は Linux だけなので、偽の fcntl で 2 つの配信の始まりを試す
        from test_service import FakeFcntl
        from mnwupdate import service

        args = types.SimpleNamespace(dir=None, port=4901)
        dist = os.path.join(self.app, "dist")
        server = types.SimpleNamespace(shutdown=mock.Mock())
        closed = {"MANABI_UPDATE_TEST_ORIGIN": "http://127.0.0.1:9"}  # 外へは決してつながない
        with mock.patch.object(serve, "__file__", self.script), mock.patch.object(service, "fcntl", FakeFcntl()), mock.patch.dict(os.environ, closed):
            err = io.StringIO()
            with mock.patch.object(sys, "stderr", err):
                first, reason = serve.start_updater(server, args, dist, ["--port", "4901"])
                self.assertIsNotNone(first, err.getvalue())
                self.addCleanup(first.stop)
                self.addCleanup(os.close, first._process_lock_fd)
                self.assertEqual(first.restart_args, ["--port", "4901"])
                second, reason = serve.start_updater(server, args, dist, ["--port", "4902"])
        self.assertEqual((second, reason), (None, "another-server"))
        self.assertIn("同じ置き場の配信", err.getvalue())

    def test_updater_that_cannot_be_imported_does_not_stop_serving(self):
        with open(os.path.join(self.app, "deploy", "zorin", "mnwupdate", "__init__.py"), "w") as f:
            f.write("def broken(:\n")
        err = self.assert_reason("updater-error")
        lines = [x for x in self.stderr_of(err).splitlines() if x.strip()]
        self.assertEqual(len(lines), 1)
        self.assertIn("[更新]", lines[0])

    @not_root
    def test_installed_place_is_supported_and_port_conflict_keeps_the_other_alone(self):
        port, proc, _ = self.start(self.script)
        status, body = self.update_status(port)
        self.assertEqual((status, body["supported"], body["current"]["version"]), (200, True, "2.1.0"))
        leftover = os.path.join(self.base, "app.next")
        os.makedirs(leftover)
        second = subprocess.run(
            [sys.executable, "-B", self.script, "--port", str(port)],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30,
            env=dict(os.environ, **ENV),
        )
        self.assertEqual(second.returncode, 3)
        self.assertIn("別のポートへは自動で切り替えません", second.stderr.decode("utf-8", "replace"))
        self.assertTrue(os.path.isdir(leftover))  # ポートを取れなかった側は、作業用のフォルダに触らない
        self.assertIsNone(proc.poll())

    @not_root
    def test_root_is_refused(self):
        layout, reason = common.detect_layout(self.script, os.path.join(self.app, "dist"), False)
        self.assertEqual((reason, layout.app), (None, self.app))
        with mock.patch.object(os, "geteuid", create=True, return_value=0):
            self.assertEqual(common.detect_layout(self.script, os.path.join(self.app, "dist"), False), (None, "root"))

    @not_root
    def test_detect_layout_shapes(self):
        dist = os.path.join(self.app, "dist")
        wrong = os.path.join(self.tmp, "else", "app", "deploy", "zorin", "serve.py")
        self.assertEqual(common.detect_layout(wrong, dist, False)[1], "not-installed")
        wrong = os.path.join(self.base, "app2", "deploy", "zorin", "serve.py")
        self.assertEqual(common.detect_layout(wrong, dist, False)[1], "not-installed")
        self.assertEqual(common.detect_layout(SERVE, dist, False)[1], "not-installed")
        self.assertEqual(common.detect_layout(self.script, os.path.join(self.tmp, "x"), True)[1], "custom-dir")
        for bad in ('{"version": "2.1"}', "{", '{"version": 2}'):
            with open(os.path.join(self.app, "parts", "main.json"), "w") as f:
                f.write(bad)
            self.assertEqual(common.detect_layout(self.script, dist, False)[1], "no-parts", bad)
        env = {"MANABI_UPDATE_TEST_ORIGIN": "http://127.0.0.1:0"}
        with open(os.path.join(self.app, "parts", "main.json"), "w") as f:
            json.dump(self.release.marks["main"], f)
        self.assertEqual(common.detect_layout(self.script, dist, False, env)[1], "bad-test-origin")
        env = dict(os.environ, MANABI_UPDATE_TEST_ORIGIN="http://127.0.0.1:4801")
        layout = common.detect_layout(self.script, dist, False, env)[0]
        self.assertEqual(layout.base, self.base)
        self.assertEqual(layout.config_file, os.path.join(self.config, "manabi-no-niwa", "updater.json"))


class FrameHeadersTest(ServeCase):
    """ほかのサイトの枠（iframe）に入れさせない見出しを、どの応答にも付ける（クリックジャッキング）"""

    def every_kind_of_response(self, port):
        host = "127.0.0.1:%d" % port
        token = self.update_status(port)[1]["token"]
        return host, [
            ("GET", "/", None, {}),
            ("GET", "/sw.js", None, {}),
            ("GET", "/version.json", None, {}),
            ("GET", "/icons/icon-192.png", None, {}),
            ("GET", "/audio/num/n1.mp3", None, {}),
            ("GET", "/assets/packs/g1-kokugo/g1-kokugo.js", None, {}),
            ("HEAD", "/", None, {}),
            ("GET", "/__manabi/health", None, {}),
            ("GET", "/__manabi/update/status", None, {}),
            ("GET", "/nothing-here", None, {}),
            ("GET", "/%00", None, {}),
            ("POST", "/", "{}", {}),
            ("POST", "/__manabi/update/check", "{}", {"Origin": "http://evil.example", "Content-Type": "application/json"}),
            (
                "POST",
                "/__manabi/update/settings",
                '{"autoCheck": true}',
                {"Origin": "http://" + host, "Content-Type": "application/json", "X-Manabi-Token": token},
            ),
            ("OPTIONS", "/__manabi/update/status", None, {}),
            ("PUT", "/", "{}", {}),
        ]

    @not_root
    def test_every_response_refuses_to_be_framed(self):
        port, _proc, _err = self.start(self.script)
        host, requests = self.every_kind_of_response(port)
        for method, path, body, headers in requests:
            with self.subTest(method + " " + path):
                status, got, _ = http_call(port, method, path, headers, body, host=host)
                names = {k.lower(): v for k, v in got}
                self.assertEqual(names.get("x-frame-options"), "DENY", status)
                self.assertEqual(names.get("content-security-policy"), "frame-ancestors 'none'", status)
                self.assertEqual(names.get("cross-origin-opener-policy"), "same-origin", status)
                self.assertNotIn("access-control-allow-origin", names)

    @not_root
    def test_every_response_is_same_origin_only_for_resources(self):
        # ほかのサイトのページが img・script・audio で読み込めないようにする（api-5）。ちょうど 1 つだけ付く
        port, _proc, _err = self.start(self.script)
        host, requests = self.every_kind_of_response(port)
        for method, path, body, headers in requests:
            with self.subTest(method + " " + path):
                status, got, _ = http_call(port, method, path, headers, body, host=host)
                values = [v for k, v in got if k.lower() == "cross-origin-resource-policy"]
                self.assertEqual(values, ["same-origin"], status)

    @not_root
    def test_the_app_itself_still_gets_everything_it_loads(self):
        # 同じ出どころの読み込み（ページ・資産・音声・アイコン・サービスワーカー）は、これまでどおり 200 で中身が届く
        port, _proc, _err = self.start(self.script)
        host = "127.0.0.1:%d" % port
        same = {"Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "no-cors"}
        for path, content in (
            ("/", b"2.1.0"),
            ("/sw.js", b"// sw 2.1.0"),
            ("/audio/num/n1.mp3", b"num-1"),
            ("/icons/icon-192.png", b"png"),
            ("/assets/packs/g1-kokugo/g1-kokugo.js", b"pack g1"),
        ):
            with self.subTest(path):
                status, got, data = http_call(port, "GET", path, same, host=host)
                self.assertEqual(status, 200)
                self.assertIn(content, data)
                self.assertIn(("Cross-Origin-Resource-Policy", "same-origin"), got)


class BadPathTest(ServeCase):
    """NUL などを含むパスは 404。例外の記録（traceback）を出さない（api-2。ほかのサイトの img から繰り返せるため）"""

    PATHS = ("/%00", "/index.html%00", "/%00?i=1", "/assets/%00.js", "/index.html%00.png", "/a%00b/c", "/%ed%a0%80", "/%ff")

    @not_root
    def test_nul_paths_are_404_and_leave_no_traceback(self):
        port, proc, err_path = self.start(self.script)
        host = "127.0.0.1:%d" % port
        for path in self.PATHS:
            for method in ("GET", "HEAD"):
                with self.subTest(method + " " + path):
                    status, got, _ = http_call(port, method, path, {"Sec-Fetch-Site": "cross-site"}, host=host)
                    self.assertEqual(status, 404)
                    names = {k.lower(): v for k, v in got}
                    self.assertEqual(names.get("cross-origin-resource-policy"), "same-origin")
                    self.assertEqual(names.get("x-frame-options"), "DENY")
        self.assertEqual(http_call(port, "GET", "/", host=host)[0], 200)  # 配信は続く
        self.assertIsNone(proc.poll())
        text = self.stderr_of(err_path)
        self.assertNotIn("Traceback", text)
        self.assertNotIn("ValueError", text)
        self.assertEqual(text, "")  # 記録は 1 行も増えない

    def start_in_process(self):
        dist = os.path.join(self.tmp, "plain-dist")
        os.makedirs(dist)
        with open(os.path.join(dist, "index.html"), "w") as f:
            f.write("<html></html>")
        port = free_port()
        server = serve.QuietServer(("127.0.0.1", port), functools.partial(serve.Handler, directory=dist))
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()

        def stop():
            server.shutdown()
            server.server_close()
            thread.join(10)

        self.addCleanup(stop)
        return port

    def test_unicode_encode_error_is_404_too(self):
        # Linux では、符号にできない文字（lone surrogate）のパスで open が UnicodeEncodeError（ValueError の仲間）になる
        port = self.start_in_process()
        error = UnicodeEncodeError("utf-8", "\ud800", 0, 1, "surrogates not allowed")
        err = io.StringIO()
        with mock.patch.object(SimpleHTTPRequestHandler, "send_head", side_effect=error), mock.patch.object(sys, "stderr", err):
            status, _, _ = http_call(port, "GET", "/anything", host="127.0.0.1:%d" % port)
        self.assertEqual(status, 404)
        self.assertEqual(err.getvalue(), "")

    def test_unexpected_error_is_one_line_with_the_type_name_only(self):
        port = self.start_in_process()
        err = io.StringIO()
        secret = os.path.join(self.tmp, "taro-yamada", "secret.txt")
        boom = RuntimeError("failed at " + secret)
        with mock.patch.object(serve.Handler, "_send_head", side_effect=boom), mock.patch.object(sys, "stderr", err):
            with self.assertRaises(OSError):  # 返事なしで切れる
                http_call(port, "GET", "/", host="127.0.0.1:%d" % port)
            wait_until(lambda: err.getvalue(), 10, message="記録が出ません")
        lines = err.getvalue().splitlines()
        self.assertEqual(len(lines), 1, err.getvalue())
        self.assertIn("RuntimeError", lines[0])
        self.assertNotIn("Traceback", err.getvalue())
        self.assertNotIn("taro-yamada", err.getvalue())
        self.assertNotIn(self.tmp, err.getvalue())

    def test_a_dropped_connection_is_not_logged(self):
        server = serve.QuietServer.__new__(serve.QuietServer)  # 待ち受けは開かない
        err = io.StringIO()
        for exc in (ConnectionResetError(), BrokenPipeError(), TimeoutError(), socket.timeout()):
            try:
                raise exc
            except OSError:
                with mock.patch.object(sys, "stderr", err):
                    server.handle_error(None, ("127.0.0.1", 1))
        self.assertEqual(err.getvalue(), "")


class KeepAliveTest(ServeCase):
    """HTTP/1.1 の keep-alive: 本文の無い GET・HEAD だけ接続を残し、ほかは閉じる（事前保存の約1万600接続を減らす）"""

    def start_in_process(self):
        dist = self.dist = os.path.join(self.tmp, "ka-dist")
        os.makedirs(os.path.join(dist, "assets"))
        with open(os.path.join(dist, "index.html"), "w") as f:
            f.write("<html>" + "x" * 5000 + "</html>")
        with open(os.path.join(dist, "assets", "a.js"), "w") as f:
            f.write("let a = 1;")
        port = free_port()
        self.accepted = []
        original_setup = serve.Handler.setup

        def setup(handler):
            original_setup(handler)
            self.accepted.append(handler.connection.getsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY))

        patcher = mock.patch.object(serve.Handler, "setup", setup)
        patcher.start()
        self.addCleanup(patcher.stop)
        server = serve.QuietServer(("127.0.0.1", port), functools.partial(serve.Handler, directory=dist))
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()

        def stop():
            server.shutdown()
            server.server_close()
            thread.join(10)

        self.addCleanup(stop)
        return port

    def setUp(self):
        super().setUp()
        self.port = self.start_in_process()
        self.host = "127.0.0.1:%d" % self.port
        self.err = io.StringIO()
        patcher = mock.patch.object(sys, "stderr", self.err)
        patcher.start()
        self.addCleanup(patcher.stop)

    def conn(self):
        return http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)

    def request(self, c, method, path, headers=None):
        c.putrequest(method, path, skip_host=True)
        c.putheader("Host", self.host)
        for k, v in (headers or {}).items():
            c.putheader(k, v)
        c.endheaders()
        return c.getresponse()

    def raw(self, text, **kwargs):
        return raw_http(self.port, text.encode("latin-1"), **kwargs)

    def assert_quiet(self):
        self.assertEqual(self.err.getvalue(), "")

    def test_two_gets_share_one_connection(self):
        c = self.conn()
        r1 = self.request(c, "GET", "/")
        self.assertEqual(r1.version, 11)
        self.assertFalse(r1.will_close)
        body1 = r1.read()
        self.assertEqual(len(body1), int(r1.getheader("Content-Length")))
        port1 = c.sock.getsockname()[1]
        r2 = self.request(c, "GET", "/assets/a.js")
        self.assertFalse(r2.will_close)
        self.assertEqual(r2.read(), b"let a = 1;")
        self.assertEqual(c.sock.getsockname()[1], port1)
        c.close()
        self.assert_quiet()

    def test_head_then_get(self):
        c = self.conn()
        r1 = self.request(c, "HEAD", "/")
        length = int(r1.getheader("Content-Length"))
        self.assertEqual(r1.read(), b"")
        self.assertFalse(r1.will_close)
        r2 = self.request(c, "GET", "/")
        self.assertEqual(len(r2.read()), length)
        c.close()

    def test_several_routes_on_one_connection(self):
        c = self.conn()
        r = self.request(c, "GET", serve.HEALTH_PATH)
        self.assertEqual(json.loads(r.read())["app"], serve.APP_NAME)
        self.assertFalse(r.will_close)
        r = self.request(c, "GET", "/assets")  # ディレクトリの 301
        self.assertEqual((r.status, r.getheader("Content-Length")), (301, "0"))
        self.assertEqual(r.read(), b"")
        self.assertFalse(r.will_close)
        r = self.request(c, "GET", "/assets/a.js")
        last = r.getheader("Last-Modified")
        r.read()
        r = self.request(c, "GET", "/assets/a.js", {"If-Modified-Since": last})  # 304
        self.assertEqual(r.status, 304)
        self.assertEqual(r.read(), b"")
        self.assertFalse(r.will_close)
        r = self.request(c, "GET", "/")
        self.assertEqual(r.status, 200)
        r.read()
        c.close()
        self.assert_quiet()

    def test_errors_close_with_exactly_one_connection_close(self):
        cases = {
            "404": "GET /nothing HTTP/1.1\r\nHost: {h}\r\n\r\n",
            "nul": "GET /%00 HTTP/1.1\r\nHost: {h}\r\n\r\n",
            "bad host": "GET / HTTP/1.1\r\nHost: evil.example\r\n\r\n",
            "405": "POST / HTTP/1.1\r\nHost: {h}\r\nContent-Length: 0\r\n\r\n",
            "501": "PUT / HTTP/1.1\r\nHost: {h}\r\nContent-Length: 0\r\n\r\n",
            "unknown method": "FROB / HTTP/1.1\r\nHost: {h}\r\n\r\n",
        }
        for name, text in cases.items():
            with self.subTest(name):
                got, closed = self.raw(text.replace("{h}", self.host))
                self.assertTrue(closed, got)
                head = got.split(b"\r\n\r\n", 1)[0].lower()
                self.assertEqual(head.count(b"connection: close"), 1, got)
                self.assertEqual(got.count(b"HTTP/1."), 1, got)

    def test_broken_request_line_closes(self):
        # 版を読めない要求は HTTP/0.9 扱いで、見出しなしの 400 を返して閉じる
        for text in ("GET / HTTP/1.x\r\n\r\n", "GARBAGE\r\n\r\n"):
            with self.subTest(text):
                got, closed = self.raw(text)
                self.assertTrue(closed)
                self.assertIn(b"Error code: 400", got)

    def test_bad_host_on_second_request_is_403_and_closes(self):
        text = "GET / HTTP/1.1\r\nHost: %s\r\n\r\nGET / HTTP/1.1\r\nHost: evil.example\r\n\r\n" % self.host
        got, closed = self.raw(text)
        self.assertTrue(closed)
        self.assertEqual(got.count(b"HTTP/1.1 200"), 1)
        self.assertEqual(got.count(b"HTTP/1.1 403"), 1)

    def test_get_with_a_body_closes_and_does_not_read_it_as_a_request(self):
        follow = "GET / HTTP/1.1\r\nHost: %s\r\n\r\n" % self.host
        for name, extra, body in (
            ("content-length", "Content-Length: %d\r\n" % len(follow), follow),
            ("chunked", "Transfer-Encoding: chunked\r\n", "%x\r\n%s\r\n0\r\n\r\n" % (len(follow), follow)),
        ):
            with self.subTest(name):
                text = "GET / HTTP/1.1\r\nHost: %s\r\n%s\r\n%s" % (self.host, extra, body)
                got, closed = self.raw(text)
                self.assertTrue(closed)
                self.assertEqual(got.count(b"HTTP/1.1 "), 1, got)
                self.assertIn(b"connection: close", got.lower())

    def test_http_10_and_connection_close_are_closed(self):
        got, closed = self.raw("GET / HTTP/1.0\r\nHost: %s\r\n\r\n" % self.host)
        self.assertTrue(closed)
        self.assertTrue(got.startswith(b"HTTP/1.1 200"), got[:20])
        got, closed = self.raw("GET / HTTP/1.1\r\nHost: %s\r\nConnection: close\r\n\r\n" % self.host)
        self.assertTrue(closed)
        self.assertEqual(got.lower().split(b"\r\n\r\n", 1)[0].count(b"connection: close"), 1)

    def test_two_pipelined_requests_get_two_responses(self):
        one = "GET /assets/a.js HTTP/1.1\r\nHost: %s\r\n\r\n" % self.host
        got, closed = self.raw(one + one, stop_after=b"let a = 1;", stop_count=2)
        self.assertFalse(closed)
        self.assertEqual(got.count(b"HTTP/1.1 200"), 2)

    def test_http_10_with_keep_alive_is_closed_with_one_connection_close(self):
        got, closed = self.raw("GET / HTTP/1.0\r\nHost: %s\r\nConnection: keep-alive\r\n\r\n" % self.host)
        self.assertTrue(closed, got)
        self.assertEqual(got.count(b"HTTP/1."), 1, got)
        self.assertEqual(got.lower().split(b"\r\n\r\n", 1)[0].count(b"connection: close"), 1)

    def test_idle_timeout_is_30_seconds(self):
        self.assertEqual(serve.IDLE_TIMEOUT, 30)
        self.assertEqual(serve.Handler.timeout, serve.IDLE_TIMEOUT)

    def test_malformed_header_line_closes(self):
        # コロンの無い行で見出しの解析が終わり、後ろの Content-Length は見出しとして読まれない。後ろの本文を次の要求にしない
        follow = "GET / HTTP/1.1\r\nHost: %s\r\n\r\n" % self.host
        text = "GET / HTTP/1.1\r\nHost: %s\r\nbroken line\r\nContent-Length: %d\r\n\r\n%s" % (
            self.host,
            len(follow),
            follow,
        )
        got, closed = self.raw(text)
        self.assertTrue(closed, got)
        self.assertEqual(got.count(b"HTTP/1.1 "), 1, got)
        self.assertIn(b"connection: close", got.lower())

    def test_lone_cr_in_header_closes(self):
        # 単独の CR で見出しが途中で終わり、後ろの Transfer-Encoding や Content-Length は本文として残る。次の要求にしない
        follow = "GET / HTTP/1.1\r\nHost: %s\r\n\r\n" % self.host
        for line in ("Transfer-Encoding: chunked", "Content-Length: %d" % len(follow)):
            with self.subTest(line=line):
                text = "GET / HTTP/1.1\r\nHost: %s\r\nX-A: a\r\r\n%s\r\n\r\n%s" % (self.host, line, follow)
                got, closed = self.raw(text)
                self.assertTrue(closed, got)
                self.assertEqual(got.count(b"HTTP/1.1 "), 1, got)
                self.assertIn(b"connection: close", got.lower())

    def test_file_that_grows_after_content_length_sends_only_that_length(self):
        original = serve.Handler.copyfile

        def grow_then_copy(handler, source, outputfile):
            with open(os.path.join(self.dist, "assets", "a.js"), "ab") as f:
                f.write(b"EXTRA-BYTES")  # Content-Length を出したあとに伸びる
            original(handler, source, outputfile)

        one = "GET /assets/a.js HTTP/1.1\r\nHost: %s\r\n\r\n" % self.host
        two = "GET / HTTP/1.1\r\nHost: %s\r\n\r\n" % self.host
        with mock.patch.object(serve.Handler, "copyfile", grow_then_copy):
            got, closed = self.raw(one + two, stop_after=b"</html>")
        self.assertNotIn(b"EXTRA", got)
        self.assertEqual(got.count(b"HTTP/1.1 200"), 2, got)
        self.assertFalse(closed)

    def test_file_that_shrinks_closes_the_connection(self):
        original = serve.Handler.copyfile

        def shrink_then_copy(handler, source, outputfile):
            with open(os.path.join(self.dist, "assets", "a.js"), "wb") as f:
                f.write(b"let")  # 送る途中で 3 バイトに縮む
            original(handler, source, outputfile)

        one = "GET /assets/a.js HTTP/1.1\r\nHost: %s\r\n\r\n" % self.host
        with mock.patch.object(serve.Handler, "copyfile", shrink_then_copy):
            got, closed = self.raw(one, timeout=3.0)
        self.assertTrue(closed, got)

    def test_idle_connection_is_closed_quietly(self):
        with mock.patch.object(serve.Handler, "timeout", 0.3):
            got, closed = self.raw("GET / HTTP/1.1\r\nHost: %s\r\n\r\n" % self.host, timeout=3.0)
        self.assertTrue(closed)
        self.assertIn(b"HTTP/1.1 200", got)
        self.assert_quiet()

    def test_response_without_content_length_closes(self):
        def send_head(handler):
            handler.send_response(200)
            handler.send_header("Content-Type", "text/plain")
            handler.end_headers()
            handler.wfile.write(b"abc")
            return None

        with mock.patch.object(serve.Handler, "_send_head", send_head):
            got, closed = self.raw("GET / HTTP/1.1\r\nHost: %s\r\n\r\n" % self.host)
        self.assertTrue(closed)
        self.assertEqual(got.lower().split(b"\r\n\r\n", 1)[0].count(b"connection: close"), 1)
        self.assertTrue(got.endswith(b"abc"))

    def test_nagle_is_off_and_many_gets_are_fast(self):
        c = self.conn()
        start = time.monotonic()
        for _ in range(100):
            self.request(c, "GET", "/assets/a.js").read()
        elapsed = time.monotonic() - start
        c.close()
        self.assertTrue(self.accepted and all(self.accepted), self.accepted)
        self.assertLess(elapsed, 2.0)


class RestartTest(unittest.TestCase):
    layout = types.SimpleNamespace(serve_py="/home/u/.local/share/manabi-no-niwa/app/deploy/zorin/serve.py")

    def test_linux_replaces_the_process_with_the_new_serve_py(self):
        fake_os = types.SimpleNamespace(name="posix", execv=mock.Mock())
        with mock.patch.object(serve, "os", fake_os):
            serve.restart_process(self.layout, ["--port", "4900"])
        fake_os.execv.assert_called_once_with(
            sys.executable, [sys.executable, self.layout.serve_py, "--port", "4900"]
        )

    def test_failure_is_exit_code_1_with_a_message(self):
        fake_os = types.SimpleNamespace(name="posix", execv=mock.Mock(side_effect=OSError("no exec")))
        err = io.StringIO()
        with mock.patch.object(serve, "os", fake_os), mock.patch.object(sys, "stderr", err):
            self.assertEqual(serve.restart_process(self.layout, []), 1)
        self.assertIn("no exec", err.getvalue())

    def test_windows_starts_another_process_and_exits_0(self):
        fake_os = types.SimpleNamespace(name="nt", execv=mock.Mock())
        with mock.patch.object(serve, "os", fake_os), mock.patch.object(serve.subprocess, "Popen") as popen:
            self.assertEqual(serve.restart_process(self.layout, ["--port", "4900"]), 0)
        self.assertEqual(popen.call_args[0][0], [sys.executable, self.layout.serve_py, "--port", "4900"])
        fake_os.execv.assert_not_called()


class CheckUpdateTest(ServeCase):
    def setUp(self):
        super().setUp()
        self.fake = FakeGitHub()
        self.addCleanup(self.fake.stop)
        self.new = Release("2.2.0", notes=["a"])
        self.fake.set_release(self.new)

    def check(self, origin=None):
        env = {"MANABI_UPDATE_TEST_ORIGIN": origin or self.fake.origin}
        code, out, err = self.run_script(SERVE, "--check-update", env=env)
        return code, json.loads(out), err

    def test_prints_a_summary(self):
        code, out, _ = self.check()  # 置き場が無い開発用の serve.py でも動く
        self.assertEqual(code, 0)
        self.assertIsNone(out["error"])
        self.assertEqual((out["latest"]["version"], out["latest"]["tag"], out["latest"]["notes"]), ("2.2.0", "v2.2.0", ["a"]))
        self.assertEqual([p["kind"] for p in out["latest"]["parts"]], ["main", "audio-g1-g2", "audio-g3-g4"])
        self.assertEqual(out["latest"]["parts"][0]["name"], "manabi-no-niwa-2.2.0.zip")
        self.assertEqual({r["ua"] for r in self.fake.log}, {"manabi-no-niwa-updater"})

    def test_no_manifest_is_success_with_null(self):
        self.fake.manifest = None
        self.assertEqual(self.check()[:2], (0, {"latest": None, "error": None}))

    def test_failures_are_exit_1_with_a_code(self):
        self.fake.manifest = b'{"schema": 1}'
        code, out, _ = self.check()
        self.assertEqual((code, out["latest"], out["error"]["code"]), (1, None, "bad-manifest"))
        self.fake.redirect_to = "http://127.0.0.2:%d/x" % self.fake.port
        code, out, _ = self.check()
        self.assertEqual((code, out["error"]["code"]), (1, "redirect-host"))
        closed = FakeGitHub()
        origin = closed.origin
        closed.stop()
        code, out, _ = self.check(origin)
        self.assertEqual((code, out["error"]["code"]), (1, "offline"))

    def test_bad_test_origin(self):
        code, out, _ = self.check("http://localhost:4801")
        self.assertEqual((code, out["error"]["code"]), (1, "bad-test-origin"))
        self.assertEqual(self.fake.log, [])

    def test_deeply_nested_manifest_is_bad_manifest_not_a_traceback(self):
        # 深く入れ子の版の情報（64KiB 以内）でも Traceback で落ちず、決まったコードの JSON になる（fetch-3）
        self.fake.tag_redirect = True  # 転送先のタグと比べる道でも読む
        self.fake.manifest = b'{"tag":"v2.2.0","x":' + b"[" * 30000 + b"]" * 30000 + b"}"
        code, out, err = self.check()
        self.assertEqual((code, out["latest"], out["error"]["code"]), (1, None, "bad-manifest"))
        self.assertNotIn("Traceback", err)

    def run_check_with(self, error):
        fetcher = mock.Mock()
        fetcher.fetch_manifest.side_effect = error
        stdout = io.TextIOWrapper(io.BytesIO(), encoding="utf-8")
        with mock.patch.object(serve.fetch, "Fetcher", return_value=fetcher), mock.patch.object(sys, "stdout", stdout):
            code = serve.check_update()
        return code, json.loads(stdout.buffer.getvalue().decode("utf-8"))

    def test_unexpected_exception_is_internal_json(self):
        code, out = self.run_check_with(RuntimeError("/home/taro-yamada/secret"))
        self.assertEqual((code, out["latest"], out["error"]), (1, None, {"code": "internal", "detail": "RuntimeError"}))
        code, out = self.run_check_with(OSError(errno.EACCES, "Permission denied", "/home/taro-yamada/secret"))
        self.assertEqual((code, out["error"]), (1, {"code": "internal", "detail": "EACCES: Permission denied"}))


if __name__ == "__main__":
    unittest.main()
