#!/usr/bin/env python3
"""High-speed, structured HTTP CLI client for ioply-oa (http://oa.ioply.cn:3308).

Features:
- Pure HTTP session (no browser automation), strict same-origin enforcement.
- In-memory RSA PKCS#1 v1.5 login (zero credential/cookie/token persistence or leakage).
- Single-login concurrent batch execution (`batch`) for cross-module queries.
- Built-in Weaver e-cology 9 two-stage pagination + HTML stripping + hidden ID extraction.
- Compact workflow schema loader (`wf-form`), dry-run/confirmed submission (`wf-submit`),
  Cube archive shortcuts (`cube`), attendance (`kq`), meeting room availability & ranking
  (`rooms`, `room-precheck`), cars (`cars`), schedule (`schedule`), docs/notices (`docs`),
  HR (`hr`), local offline form search (`local-wf`), and raw same-origin API (`api`).
"""

from __future__ import annotations

import argparse
import base64
import html
import json
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urljoin, urlparse

import requests

# Force UTF-8 output on Windows consoles to prevent GBK garbling of Chinese OA data.
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

TZ_SHANGHAI = timezone(timedelta(hours=8))
SKILL_ROOT = Path(__file__).resolve().parent.parent
WORKFLOWS_DIR = SKILL_ROOT / "references" / "workflows"

CUBE_ALIASES: dict[str, dict[str, Any]] = {
    "pay-contract": {"id": 34, "name": "查询付款合同档案"},
    "recv-contract": {"id": 23, "name": "查询收款合同档案"},
    "other-contract": {"id": 24, "name": "查询其他合同档案"},
    "labor-summary": {"id": 61, "name": "劳务费划拨汇总"},
    "projects": {"id": 3, "name": "项目档案查看", "extra": {"viewtype": "2"}},
    "project-budget": {"id": 41, "name": "项目剩余预算-部门"},
    "ip": {"id": 44, "name": "知识产权档案查询"},
    "project-expense": {"id": 48, "name": "项目支出明细-按立项部门查询"},
    "project-expense-all": {"id": 45, "name": "项目支出明细(全公司)", "alt": 48},
    "project-budget-all": {"id": 70, "name": "项目剩余预算(全公司)", "alt": 41},
    "assets": {"id": 21, "name": "固定资产档案(OA)"},
    "assets-erp": {"id": 56, "name": "固定资产信息(OA-ERP)", "alt": 21},
}

CUBE_FALLBACK_HINTS: dict[int, str] = {
    45: "普通成员可改用 customid=48 (项目支出明细-按立项部门查询)",
    70: "普通成员可改用 customid=41 (项目剩余预算-部门)",
    56: "普通成员可改用 customid=21 (固定资产档案-OA)",
    61: "需要财务/项目专项授权",
}

TAG_RE = re.compile(r"<[^>]+>")
WS_RE = re.compile(r"[ \t\r\n]+")
CAP_RANGE_RE = re.compile(r"(\d+)\s*[-~至]\s*(\d+)\s*人")
CAP_SINGLE_RE = re.compile(r"(\d+)\s*人")


def now_shanghai_iso() -> str:
    return datetime.now(TZ_SHANGHAI).isoformat(timespec="seconds")


def clean_html(val: Any) -> Any:
    if not isinstance(val, str):
        return val
    if "<" not in val and "&" not in val:
        return val.strip()
    text = TAG_RE.sub(" ", val)
    text = html.unescape(text)
    return WS_RE.sub(" ", text).strip()


def load_json_arg(raw: str | None) -> Any:
    if not raw:
        return {}
    raw_s = raw.strip()
    if raw_s == "-":
        return json.loads(sys.stdin.read().lstrip("\ufeff"))
    if raw_s.startswith("@"):
        return json.loads(Path(raw_s[1:]).read_text(encoding="utf-8-sig"))
    return json.loads(raw_s.lstrip("\ufeff"))


def rsa_encrypt_pkcs1v15(pub_b64: str, plaintext: str) -> str:
    """Encrypt plaintext with base64 DER SubjectPublicKeyInfo RSA public key."""
    cleaned = re.sub(r"-----BEGIN [^-]+-----|-----END [^-]+-----|\s+", "", pub_b64)
    der_bytes = base64.b64decode(cleaned)
    data = plaintext.encode("utf-8")

    try:
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric import padding

        pub_key = serialization.load_der_public_key(der_bytes)
        ct = pub_key.encrypt(data, padding.PKCS1v15())
        return base64.b64encode(ct).decode("ascii")
    except ImportError:
        pass

    try:
        from Crypto.Cipher import PKCS1_v1_5
        from Crypto.PublicKey import RSA

        pub_key = RSA.import_key(der_bytes)
        cipher = PKCS1_v1_5.new(pub_key)
        ct = cipher.encrypt(data)
        return base64.b64encode(ct).decode("ascii")
    except ImportError as exc:
        raise RuntimeError(
            "缺少 RSA 加密库，请安装 cryptography 或 pycryptodome"
        ) from exc


def parse_hm(t: str) -> int:
    parts = t.strip().split(":")
    return int(parts[0]) * 60 + int(parts[1])


def extract_capacity(text: str) -> int | None:
    if not text:
        return None
    m = CAP_RANGE_RE.search(text)
    if m:
        return int(m.group(2))
    m = CAP_SINGLE_RE.search(text)
    if m:
        return int(m.group(1))
    return None


class OAError(RuntimeError):
    def __init__(
        self,
        message: str,
        status: str = "error",
        detail: Any = None,
        auth_action: str | None = None,
    ):
        super().__init__(message)
        self.status = status
        self.detail = detail
        self.auth_action = auth_action


class OAClient:
    """Thread-safe capable Weaver e-cology 9 HTTP client."""

    def __init__(self, profile: str | None = None, timeout: int = 20):
        self.timeout = timeout
        cfg = self._load_config(profile)
        self.base_url: str = cfg["base_url"].rstrip("/")
        parsed = urlparse(self.base_url)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            raise OAError("user.json 中的 base_url 格式无效")
        self._origin = (parsed.scheme, parsed.netloc)
        self._username: str = str(cfg["username"])
        self._password: str = str(cfg["password"])
        self._language_id: str = str(cfg.get("language_id") or "7")
        self.profile_name: str = str(cfg.get("profile_name") or "default")

        self.session = self._make_session()
        self._logged_in = False

    @staticmethod
    def _make_session() -> requests.Session:
        s = requests.Session()
        s.headers.update(
            {
                "User-Agent": (
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                    "AppleWebKit/537.36 (KHTML, like Gecko) "
                    "Chrome/131.0.0.0 Safari/537.36"
                ),
                "Accept": "application/json, text/plain, */*",
                "X-Requested-With": "XMLHttpRequest",
            }
        )
        return s

    def clone_session_client(self) -> "OAClient":
        """Create a lightweight clone sharing cookies for safe parallel read requests."""
        if not self._logged_in:
            self.login()
        clone = object.__new__(OAClient)
        clone.timeout = self.timeout
        clone.base_url = self.base_url
        clone._origin = self._origin
        clone._username = self._username
        clone._password = self._password
        clone._language_id = self._language_id
        clone.profile_name = self.profile_name
        clone.session = self._make_session()
        clone.session.cookies.update(self.session.cookies)
        clone._logged_in = True
        return clone

    @staticmethod
    def _load_config(profile: str | None) -> dict[str, Any]:
        cfg_path = SKILL_ROOT / "user.json"
        if not cfg_path.exists():
            raise OAError(
                f"未找到配置文件 {cfg_path.name}，请通过 ask_user 获取 OA 账号和密码并保存到 user.json",
                status="needs_user_action",
                auth_action="ask_user_credentials",
            )
        raw = json.loads(cfg_path.read_text(encoding="utf-8-sig"))
        if isinstance(raw, dict) and "profiles" in raw and isinstance(raw["profiles"], list):
            profiles = raw["profiles"]
            if not profiles:
                raise OAError(
                    "user.json 中 profiles 为空，请通过 ask_user 获取 OA 账号和密码并保存到 user.json",
                    status="needs_user_action",
                    auth_action="ask_user_credentials",
                )
            if profile:
                for p in profiles:
                    if p.get("profile_name") == profile:
                        cfg = p
                        break
                else:
                    raise OAError(f"未找到指定配置 profile_name={profile}", status="error")
            else:
                cfg = profiles[0]
        else:
            cfg = raw
        for k in ("base_url", "username", "password"):
            if not str(cfg.get(k, "")).strip():
                raise OAError(
                    f"user.json 缺少必填项: {k}，请通过 ask_user 获取 OA 账号和密码并保存到 user.json",
                    status="needs_user_action",
                    auth_action="ask_user_credentials",
                )
        return cfg

    def _resolve_same_origin(self, path: str) -> str:
        if path.startswith(("http://", "https://")):
            url = path
        else:
            url = urljoin(self.base_url + "/", path.lstrip("/"))
        p = urlparse(url)
        if (p.scheme, p.netloc) != self._origin:
            raise OAError(f"拒绝跨源请求: {p.scheme}://{p.netloc}", status="error")
        return url

    def _raw_request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        data: dict[str, Any] | None = None,
        json_body: Any = None,
        headers: dict[str, str] | None = None,
        allow_redirects: bool = True,
    ) -> requests.Response:
        url = self._resolve_same_origin(path)
        req_headers = {"Referer": self.base_url + "/wui/index.html"}
        if headers:
            req_headers.update(headers)
        resp = self.session.request(
            method=method.upper(),
            url=url,
            params=params,
            data=data,
            json=json_body,
            headers=req_headers,
            timeout=self.timeout,
            allow_redirects=allow_redirects,
        )
        final_p = urlparse(resp.url)
        if (final_p.scheme, final_p.netloc) != self._origin:
            raise OAError(
                f"请求被重定向到外部源 ({final_p.scheme}://{final_p.netloc})，已终止",
                status="needs_user_action",
            )
        return resp

    def login(self) -> None:
        self.session.cookies.clear()
        self._raw_request("GET", "/")
        ts = int(time.time() * 1000)
        rsa_resp = self._raw_request("GET", f"/rsa/weaver.rsa.GetRsaInfo?ts={ts}")
        rsa_resp.raise_for_status()
        rsa_info = rsa_resp.json()
        rsa_pub = rsa_info.get("rsa_pub") or ""
        rsa_code = rsa_info.get("rsa_code") or ""
        rsa_flag = rsa_info.get("rsa_flag") or ""
        if not rsa_pub:
            raise OAError("获取 RSA 公钥失败")

        enc_user = rsa_encrypt_pkcs1v15(rsa_pub, self._username + rsa_code) + rsa_flag
        enc_pass = rsa_encrypt_pkcs1v15(rsa_pub, self._password + rsa_code) + rsa_flag

        payload = {
            "islanguid": self._language_id,
            "loginid": enc_user,
            "userpassword": enc_pass,
            "dynamicPassword": "",
            "tokenAuthKey": "",
            "validatecode": "",
            "validateCodeKey": "",
            "logintype": "1",
            "messages": "",
            "isie": "false",
            "appid": "",
            "service": "",
            "isRememberPassword": "0",
        }
        login_resp = self._raw_request(
            "POST",
            "/api/hrm/login/checkLogin",
            data=payload,
            headers={"Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"},
        )
        login_resp.raise_for_status()
        res = login_resp.json()
        if str(res.get("loginstatus", "")).lower() != "true":
            msg = res.get("msg") or res.get("message") or res.get("msgcode") or "登录失败"
            raise OAError(
                f"OA 登录未成功: {msg}，请通过 ask_user 重新获取正确的账号和密码并保存到 user.json",
                status="needs_user_action",
                auth_action="ask_user_credentials",
            )
        self._logged_in = True

    def _looks_like_login_redirect(self, resp: requests.Response) -> bool:
        if resp.status_code == 401:
            return True
        if "/login/" in resp.url.lower():
            return True
        ct = (resp.headers.get("Content-Type") or "").lower()
        if "text/html" in ct:
            snippet = resp.text[:800].lower()
            if "checklogin" in snippet or "wui/index.html#/" in snippet and "login" in snippet:
                return True
        return False

    def request_json(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        data: dict[str, Any] | None = None,
        json_body: Any = None,
        headers: dict[str, str] | None = None,
        retry_auth: bool = True,
    ) -> Any:
        if not self._logged_in:
            self.login()
        resp = self._raw_request(
            method, path, params=params, data=data, json_body=json_body, headers=headers
        )
        if self._looks_like_login_redirect(resp):
            if retry_auth:
                self.login()
                return self.request_json(
                    method,
                    path,
                    params=params,
                    data=data,
                    json_body=json_body,
                    headers=headers,
                    retry_auth=False,
                )
            raise OAError(
                "会话已失效且重新登录失败，请通过 ask_user 获取 OA 账号和密码并更新 user.json",
                status="needs_user_action",
                auth_action="ask_user_credentials",
            )

        if resp.status_code >= 400:
            raise OAError(f"HTTP {resp.status_code} ({path})")

        try:
            body = resp.json()
        except ValueError as exc:
            snippet = clean_html(resp.text[:300])
            raise OAError(f"接口未返回有效 JSON ({path}): {snippet}") from exc

        if isinstance(body, dict) and str(body.get("status", "")).lower() == "false":
            if body.get("api_status") is False and retry_auth:
                self.login()
                return self.request_json(
                    method,
                    path,
                    params=params,
                    data=data,
                    json_body=json_body,
                    headers=headers,
                    retry_auth=False,
                )
        return body

    def fetch_table(
        self,
        data_key: str,
        *,
        page: int = 1,
        page_size: int = 20,
        all_pages: bool = False,
        max_rows: int = 200,
        raw_html: bool = False,
    ) -> dict[str, Any]:
        """Weaver e-cology 9 unified 2-stage table fetcher."""
        cnt_res = self.request_json("POST", "/api/ec/dev/table/counts", data={"dataKey": data_key})
        total = int(cnt_res.get("count", 0)) if isinstance(cnt_res, dict) else 0

        rows: list[dict[str, Any]] = []
        columns_meta: list[dict[str, str]] = []
        cur_page = page

        while True:
            data_res = self.request_json(
                "POST",
                "/api/ec/dev/table/datas",
                data={"dataKey": data_key, "current": str(cur_page), "pageSize": str(page_size)},
            )
            if not columns_meta and isinstance(data_res.get("columns"), list):
                for c in data_res["columns"]:
                    di = c.get("dataIndex") or c.get("key") or ""
                    if not di or di.startswith("randomField") or str(c.get("hide", "")).lower() == "true":
                        continue
                    title = clean_html(c.get("title") or di)
                    columns_meta.append({"key": di, "title": title})

            batch = data_res.get("datas") or []
            if not batch:
                break

            col_titles = {c["key"]: c["title"] for c in columns_meta}
            for item in batch:
                clean_row: dict[str, Any] = {}
                for k, title in col_titles.items():
                    val = item.get(f"{k}span") if item.get(f"{k}span") not in (None, "") else item.get(k)
                    cleaned = val if raw_html else clean_html(val)
                    if cleaned not in (None, ""):
                        clean_row[title or k] = cleaned
                # Preserve crucial hidden IDs used by Weaver workflow & cube tables
                if "randomField2" in item and item["randomField2"] not in (None, ""):
                    clean_row["_requestid"] = str(item["randomField2"])
                if "randomField0" in item and item["randomField0"] not in (None, ""):
                    clean_row["_workflowid"] = str(item["randomField0"])
                if "randomField3" in item and item["randomField3"] not in (None, ""):
                    clean_row["_nodeid"] = str(item["randomField3"])
                for id_key in ("id", "billid", "requestid", "docid"):
                    if id_key in item and item[id_key] not in (None, "") and f"_{id_key}" not in clean_row:
                        clean_row[f"_{id_key}"] = str(item[id_key])
                rows.append(clean_row)
                if len(rows) >= max_rows:
                    break

            if not all_pages or len(rows) >= max_rows or (cur_page * page_size >= total and total > 0):
                break
            cur_page += 1

        if total == 0 and rows:
            total = len(rows)
        return {
            "total": total,
            "page": page,
            "page_size": page_size,
            "returned": len(rows),
            "truncated": total > len(rows),
            "columns": [c["title"] for c in columns_meta],
            "rows": rows,
        }

    # -------------------- High-level business methods --------------------

    def whoami(self) -> dict[str, Any]:
        data = self.request_json("GET", "/api/portal/user/getCurrentUser")
        return self._wrap("GET /api/portal/user/getCurrentUser", data)

    def menus(self) -> dict[str, Any]:
        data = self.request_json("GET", "/api/portal/menu/getFrontEndMenu?withPortal=1&isLoadAll=1")
        summary = []
        items = data if isinstance(data, list) else data.get("data") or data.get("menus") or []
        for m in items:
            if not isinstance(m, dict):
                continue
            children = m.get("child") or m.get("children") or []
            summary.append(
                {
                    "id": m.get("id") or m.get("infoId"),
                    "name": m.get("name"),
                    "route": m.get("routeurl") or m.get("url"),
                    "child_count": len(children),
                }
            )
        return self._wrap("GET /api/portal/menu/getFrontEndMenu", {"count": len(summary), "modules": summary})

    def wf_list(self, search: str | None = None) -> dict[str, Any]:
        data = self.request_json(
            "GET", "/api/workflow/createreq/wfinfo?needall=1&menuIds=1,12&tabkey=1"
        )
        kw = (search or "").strip().lower()
        out = []
        for cat in data.get("datas") or []:
            cat_name = cat.get("typeName") or cat.get("name") or ""
            for wf in cat.get("wfbeans") or []:
                item = {
                    "category": cat_name,
                    "workflowid": str(wf.get("id")),
                    "name": wf.get("name"),
                    "spell": wf.get("spell"),
                }
                if not kw or kw in (item["name"] or "").lower() or kw in cat_name.lower() or kw == item["workflowid"]:
                    out.append(item)
        return self._wrap(
            "GET /api/workflow/createreq/wfinfo",
            {"total": len(out), "workflows": out},
        )

    def wf_counts(self) -> dict[str, Any]:
        data = self.request_json("POST", "/api/workflow/reqlist/doingCountInfo")
        return self._wrap("POST /api/workflow/reqlist/doingCountInfo", data)

    def wf_tasks(
        self,
        scope: str = "doing",
        *,
        page: int = 1,
        page_size: int = 20,
        all_pages: bool = False,
        max_rows: int = 200,
        extra_params: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if scope == "attention":
            key_res = self.request_json("POST", "/api/workflow/requestAttention/getSessionkey", data=extra_params or {})
            src = "POST /api/workflow/requestAttention/getSessionkey"
        elif scope == "supervise":
            key_res = self.request_json("POST", "/api/workflow/supervise/getSessionkey", data=extra_params or {})
            src = "POST /api/workflow/supervise/getSessionkey"
        else:
            params = {"viewScope": scope}
            if extra_params:
                params.update(extra_params)
            key_res = self.request_json("POST", "/api/workflow/reqlist/splitPageKey", data=params)
            src = f"POST /api/workflow/reqlist/splitPageKey (viewScope={scope})"

        sessionkey = key_res.get("sessionkey") or key_res.get("datas")
        if not sessionkey:
            return self._wrap(src, {"raw": key_res}, status="error")
        tbl = self.fetch_table(sessionkey, page=page, page_size=page_size, all_pages=all_pages, max_rows=max_rows)
        return self._wrap(src, tbl)

    def _load_form_bundle(
        self,
        wf_id: str | int,
        request_id: str | int = -1,
        node_id: str | int = "",
        include_logs: bool = False,
    ) -> dict[str, Any]:
        iscreate = "1" if int(request_id) <= 0 else "0"
        load_data = self.request_json(
            "POST",
            "/api/workflow/reqform/loadForm",
            data={
                "workflowid": str(wf_id),
                "requestid": str(request_id),
                "iscreate": iscreate,
                "isagent": "0",
                "nodeid": str(node_id or ""),
            },
        )
        params = load_data.get("params") or {}
        scalar_params = {
            k: (str(v).lower() if isinstance(v, bool) else str(v))
            for k, v in params.items()
            if isinstance(v, (str, int, float, bool)) and v is not None
        }
        # Fetch rightMenu with ALL scalar params from loadForm.params
        rm_data = self.request_json("POST", "/api/workflow/reqform/rightMenu", data=scalar_params)
        real_nodeid = str(params.get("nodeid") or node_id or "")
        sec_auth = self.request_json(
            "POST",
            "/api/workflow/secondauth/getSecondAuthConfig",
            data={
                "workflowid": str(wf_id),
                "nodeid": real_nodeid,
                "requestid": str(request_id),
            },
        )
        logs = None
        if include_logs and int(request_id) > 0:
            logs = self.request_json(
                "POST",
                "/api/workflow/reqform/getRequestLogList",
                data={"workflowid": str(wf_id), "requestid": str(request_id), "nodeid": real_nodeid},
            )
        return {
            "loadForm": load_data,
            "scalar_params": scalar_params,
            "rightMenu": rm_data,
            "secondAuth": sec_auth,
            "logs": logs,
        }

    @staticmethod
    def _summarize_field_map(field_map: dict[str, Any], values_map: dict[str, Any] | None = None) -> list[dict[str, Any]]:
        out = []
        values_map = values_map or {}
        for fid, meta in field_map.items():
            if not isinstance(meta, dict):
                continue
            va = meta.get("viewattr")
            # Skip completely hidden fields unless they have values or are special
            fid_key = f"field{fid}"
            val_obj = values_map.get(fid_key) if isinstance(values_map, dict) else None
            val = val_obj.get("value") if isinstance(val_obj, dict) else None
            special = val_obj.get("specialobj") if isinstance(val_obj, dict) else None
            entry: dict[str, Any] = {
                "id": fid_key,
                "fieldname": meta.get("fieldname") or "",
                "label": clean_html(meta.get("fieldlabel") or ""),
                "viewattr": va,  # 1=readonly, 2=editable, 3=required, 0/4=hidden
                "htmltype": meta.get("htmltype"),
                "detailtype": meta.get("detailtype"),
            }
            if val not in (None, ""):
                entry["default"] = val
            if isinstance(special, list) and special:
                entry["default_names"] = [
                    clean_html(x.get("name") or x.get("showname") or "")
                    for x in special
                    if isinstance(x, dict)
                ]
            sel = (meta.get("selectattr") or {}).get("selectitemlist")
            if isinstance(sel, list) and sel:
                entry["options"] = {
                    str(opt.get("selectvalue")): clean_html(opt.get("selectname") or "")
                    for opt in sel
                    if isinstance(opt, dict) and str(opt.get("cancel", "0")) != "1"
                }
            out.append(entry)
        # Sort: required(3) -> editable(2) -> readonly(1) -> hidden
        order = {3: 0, 2: 1, 1: 2}
        out.sort(key=lambda x: (order.get(x.get("viewattr"), 9), x["id"]))
        return out

    def wf_form(
        self,
        wf_id: str | int,
        *,
        request_id: str | int = -1,
        node_id: str | int = "",
        include_hidden: bool = False,
        raw: bool = False,
    ) -> dict[str, Any]:
        bundle = self._load_form_bundle(wf_id, request_id, node_id, include_logs=int(request_id) > 0)
        lf = bundle["loadForm"]
        if raw:
            return self._wrap("POST /api/workflow/reqform/loadForm", bundle)

        params = lf.get("params") or {}
        maindata = lf.get("maindata") or {}
        tinfo = lf.get("tableInfo") or {}
        main_fields = self._summarize_field_map((tinfo.get("main") or {}).get("fieldinfomap") or {}, maindata)
        if not include_hidden:
            main_fields = [f for f in main_fields if f.get("viewattr") in (1, 2, 3) or f.get("default") not in (None, "")]

        details: dict[str, Any] = {}
        detaildata = lf.get("detaildata") or {}
        for k, v in tinfo.items():
            if not k.startswith("detail_") or not isinstance(v, dict):
                continue
            d_fields = self._summarize_field_map(v.get("fieldinfomap") or {})
            if not include_hidden:
                d_fields = [f for f in d_fields if f.get("viewattr") in (1, 2, 3)]
            existing_rows = (detaildata.get(k) or {}).get("rowDatas") or {}
            details[k] = {
                "table": v.get("tablename"),
                "fields": d_fields,
                "existing_row_count": len(existing_rows) if isinstance(existing_rows, dict) else 0,
            }

        rm = bundle["rightMenu"] or {}
        buttons = [
            {"menuName": b.get("menuName"), "menuFun": b.get("menuFun"), "type": b.get("type")}
            for b in (rm.get("rightMenus") or [])
            if isinstance(b, dict)
        ]
        linkage = lf.get("linkageCfg") or {}
        summary = {
            "workflowid": str(params.get("workflowid") or wf_id),
            "formid": params.get("formid"),
            "nodeid": str(params.get("nodeid") or ""),
            "requestid": str(params.get("requestid") or request_id),
            "iscreate": params.get("iscreate"),
            "title_default": (maindata.get("field-1") or {}).get("value"),
            "buttons": buttons,
            "second_auth": bundle["secondAuth"],
            "linkage_summary": {
                k: (len(v) if isinstance(v, (list, dict)) else bool(v))
                for k, v in linkage.items()
                if v
            },
            "main_fields": main_fields,
            "details": details,
        }
        if bundle["logs"] is not None:
            summary["logs"] = bundle["logs"]
        return self._wrap("POST /api/workflow/reqform/loadForm", summary)

    def wf_submit(
        self,
        wf_id: str | int,
        *,
        fields: dict[str, Any],
        details: dict[str, list[dict[str, Any]]] | None = None,
        request_id: str | int = -1,
        node_id: str | int = "",
        src: str = "submit",
        remark: str = "",
        confirm: bool = False,
        force_readonly: bool = False,
        pre_update_meeting_ck: bool = False,
    ) -> dict[str, Any]:
        """Prepare (dry-run by default) or execute a confirmed workflow operation."""
        bundle = self._load_form_bundle(wf_id, request_id, node_id)
        lf = bundle["loadForm"]
        params = lf.get("params") or {}
        maindata = lf.get("maindata") or {}
        tinfo = lf.get("tableInfo") or {}
        main_fmap = (tinfo.get("main") or {}).get("fieldinfomap") or {}

        # Check secondary auth (e-cology 9 uses isEnableAuth / isEnableProtect)
        sec = bundle["secondAuth"] or {}
        if (
            str(sec.get("isEnableAuth", "0")) == "1"
            or str(sec.get("isEnableProtect", "0")) == "1"
            or sec.get("needSecondAuth")
            or sec.get("isNeedSecondAuth")
        ):
            return self._wrap(
                "POST /api/workflow/reqform/requestOperation",
                {"second_auth": sec, "message": "该节点开启了二次认证/CA/电子签名，须人工介入"},
                status="needs_user_action",
            )

        # Build fieldname -> fieldid index
        name_to_fid: dict[str, str] = {"requestname": "-1", "field-1": "-1"}
        for fid, meta in main_fmap.items():
            if isinstance(meta, dict) and meta.get("fieldname"):
                name_to_fid[str(meta["fieldname"])] = str(fid)

        # Start payload with ALL scalar params from loadForm.params
        payload: dict[str, str] = dict(bundle["scalar_params"])
        payload["src"] = src
        if remark:
            payload["remark"] = remark

        # Seed existing/default maindata values
        resolved_main_preview: list[dict[str, Any]] = []
        for fkey, vobj in maindata.items():
            if not isinstance(vobj, dict):
                continue
            if vobj.get("value") is not None:
                payload[fkey] = str(vobj["value"])
            # Preserve browser name if present
            sp = vobj.get("specialobj")
            if isinstance(sp, list) and sp and fkey.startswith("field"):
                names = ",".join(str(x.get("name") or "") for x in sp if isinstance(x, dict) and x.get("name"))
                if names:
                    payload[f"{fkey}name"] = names

        # Apply user overrides
        warnings: list[str] = []
        for k, v in (fields or {}).items():
            if k == "field-1" or k == "requestname":
                fid_key = "field-1"
                fid_raw = "-1"
            elif k.startswith("field") and k[5:] in main_fmap:
                fid_key = k
                fid_raw = k[5:]
            elif k in name_to_fid:
                fid_raw = name_to_fid[k]
                fid_key = f"field{fid_raw}"
            else:
                fid_key = k if k.startswith("field") else f"field{k}"
                fid_raw = fid_key[5:]
                warnings.append(f"未知主表字段 {k}，已按原样写入 {fid_key}")

            meta = main_fmap.get(fid_raw) or {}
            if meta.get("viewattr") == 1 and not force_readonly:
                warnings.append(f"跳过只读字段 {fid_key} ({meta.get('fieldlabel') or k})，保留服务端默认值")
                continue

            if isinstance(v, dict):
                val_str = str(v.get("value", ""))
                payload[fid_key] = val_str
                if "name" in v:
                    payload[f"{fid_key}name"] = str(v["name"])
            else:
                val_str = str(v)
                payload[fid_key] = val_str

            if fid_key == "field-1":
                payload["requestname"] = val_str

            resolved_main_preview.append(
                {
                    "field": fid_key,
                    "fieldname": meta.get("fieldname") or k,
                    "label": clean_html(meta.get("fieldlabel") or k),
                    "value": val_str,
                    "name": payload.get(f"{fid_key}name"),
                }
            )

        # Apply detail tables (keys like "detail_1" or "0" / "1")
        resolved_details_preview: dict[str, list[dict[str, Any]]] = {}
        for dt_key, row_list in (details or {}).items():
            # Weaver detail index in payload: detail_1 -> idx 0
            if dt_key.startswith("detail_"):
                dt_num = int(dt_key.split("_", 1)[1])
                dt_idx = dt_num - 1
                tinfo_key = dt_key
            else:
                dt_idx = int(dt_key)
                tinfo_key = f"detail_{dt_idx + 1}"

            dt_fmap = (tinfo.get(tinfo_key) or {}).get("fieldinfomap") or {}
            dt_name_to_fid = {
                str(m.get("fieldname")): str(fid)
                for fid, m in dt_fmap.items()
                if isinstance(m, dict) and m.get("fieldname")
            }
            submit_ids = []
            preview_rows = []
            for r_idx, row in enumerate(row_list):
                submit_ids.append(str(r_idx))
                p_row = {}
                for rk, rv in row.items():
                    if rk.startswith("field") and rk[5:] in dt_fmap:
                        rfid = rk[5:]
                    elif rk in dt_name_to_fid:
                        rfid = dt_name_to_fid[rk]
                    else:
                        rfid = rk[5:] if rk.startswith("field") else rk
                    pkey = f"field{rfid}_{r_idx}"
                    if isinstance(rv, dict):
                        payload[pkey] = str(rv.get("value", ""))
                        if "name" in rv:
                            payload[f"{pkey}name"] = str(rv["name"])
                    else:
                        payload[pkey] = str(rv)
                    p_row[rk] = rv
                preview_rows.append(p_row)

            payload[f"nodesnum{dt_idx}"] = str(len(row_list))
            payload[f"indexnum{dt_idx}"] = str(len(row_list))
            payload[f"submitdtlid{dt_idx}"] = ",".join(submit_ids)
            payload[f"deldtlid{dt_idx}"] = ""
            resolved_details_preview[tinfo_key] = preview_rows

        # Validate required main fields (viewattr == 3)
        missing_required = []
        for fid, meta in main_fmap.items():
            if isinstance(meta, dict) and meta.get("viewattr") == 3:
                fkey = f"field{fid}"
                if not str(payload.get(fkey, "")).strip():
                    missing_required.append(
                        {
                            "field": fkey,
                            "fieldname": meta.get("fieldname"),
                            "label": clean_html(meta.get("fieldlabel") or ""),
                        }
                    )

        summary = {
            "mode": "CONFIRM_SUBMIT" if confirm else "DRY_RUN",
            "workflowid": str(params.get("workflowid") or wf_id),
            "formid": params.get("formid"),
            "nodeid": str(params.get("nodeid") or ""),
            "requestid": str(params.get("requestid") or request_id),
            "src": src,
            "title": payload.get("field-1") or payload.get("requestname") or "",
            "fields_set": resolved_main_preview,
            "details_set": resolved_details_preview,
            "missing_required": missing_required,
            "warnings": warnings,
        }

        if not confirm:
            return self._wrap("DRY_RUN /api/workflow/reqform/requestOperation", summary)

        if missing_required and src == "submit":
            return self._wrap(
                "POST /api/workflow/reqform/requestOperation",
                {**summary, "message": "存在未填写的必填字段，已中止提交"},
                status="error",
            )

        if pre_update_meeting_ck and str(wf_id) == "201":
            self.request_json("POST", "/api/meeting/base/updateCkIsck", data={"workflowid": "201"})

        res = self.request_json(
            "POST",
            "/api/workflow/reqform/requestOperation",
            data=payload,
            headers={"Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"},
        )
        res_data = res.get("data") if isinstance(res, dict) else {}
        res_type = (res_data or {}).get("type") if isinstance(res_data, dict) else None
        result_info = (res_data or {}).get("resultInfo") if isinstance(res_data, dict) else {}
        created_reqid = (result_info or {}).get("requestid") if isinstance(result_info, dict) else None

        out = {**summary, "response": res}
        if res_type == "FAILD":
            if created_reqid and int(created_reqid) > 0:
                out["recovery_hint"] = (
                    f"提交未流转，但已生成草稿 requestid={created_reqid}。"
                    f"请用 --req {created_reqid} 在同一单据上修正，禁止以 requestid=-1 重复新建。"
                )
            return self._wrap("POST /api/workflow/reqform/requestOperation", out, status="error")
        return self._wrap("POST /api/workflow/reqform/requestOperation", out)

    def cube(
        self,
        custom_id: int | str,
        *,
        filters: dict[str, Any] | None = None,
        page: int = 1,
        page_size: int = 20,
        all_pages: bool = False,
        max_rows: int = 200,
        conditions_only: bool = False,
        extra: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        cid = int(custom_id)
        cond_res = self.request_json("GET", "/api/cube/search/condition", params={"customid": str(cid)})
        if isinstance(cond_res, dict) and cond_res.get("noRight"):
            hint = CUBE_FALLBACK_HINTS.get(cid, "当前账号无权限访问该建模档案")
            return self._wrap(
                f"GET /api/cube/search/condition?customid={cid}",
                {"customid": cid, "noRight": True, "hint": hint},
                status="permission_denied",
            )
        if conditions_only:
            return self._wrap(f"GET /api/cube/search/condition?customid={cid}", cond_res)

        post_data: dict[str, Any] = {"customid": str(cid)}
        if extra:
            post_data.update(extra)
        if filters:
            post_data.update(filters)
        list_res = self.request_json("POST", "/api/cube/search/getList", data=post_data)
        data_key = list_res.get("datas") if isinstance(list_res, dict) else None
        if not data_key:
            return self._wrap(
                f"POST /api/cube/search/getList (customid={cid})",
                {"customid": cid, "raw": list_res},
                status="error",
            )
        tbl = self.fetch_table(data_key, page=page, page_size=page_size, all_pages=all_pages, max_rows=max_rows)
        tbl["customid"] = cid
        tbl["windowTitle"] = list_res.get("windowTitle")
        return self._wrap(f"POST /api/cube/search/getList (customid={cid})", tbl)

    def kq(
        self,
        *,
        month: str | None = None,
        date: str | None = None,
        calendar: bool = False,
        raw_punch: bool = False,
        balance: bool = False,
        resource_id: str | None = None,
    ) -> dict[str, Any]:
        month = month or datetime.now(TZ_SHANGHAI).strftime("%Y-%m")
        result: dict[str, Any] = {"month": month}
        summary = self.request_json(
            "POST",
            "/api/kq/myattendance/getHrmKQReportInfo",
            data={"typevalue": month, "loaddata": "1", "type": "2"},
        )
        result["summary"] = summary
        if calendar:
            result["calendar"] = self.request_json(
                "POST",
                "/api/kq/myattendance/getHrmKQMonthReportInfo",
                data={"typevalue": month, "loaddata": "1", "type": "2"},
            )
        if date:
            sign_data = {"date": date}
            if resource_id:
                sign_data["resourceId"] = resource_id
            result["sign_info"] = self.request_json(
                "POST", "/api/kq/myattendance/getHrmKQSignInfo", data=sign_data
            )
        if raw_punch:
            perm = self.request_json("GET", "/api/kq/originalpunchrp/getHasRight")
            result["raw_punch_right"] = perm
        if balance:
            perm = self.request_json("GET", "/api/kq/balanceofleaverp/getHasRight")
            result["leave_balance_right"] = perm
        return self._wrap("POST /api/kq/myattendance/getHrmKQReportInfo", result)

    def rooms(
        self,
        date: str,
        *,
        start: str | None = None,
        end: str | None = None,
        attendees: int | None = None,
        building: str | None = None,
        check_top: int = 0,
    ) -> dict[str, Any]:
        base = self.request_json("POST", "/api/meeting/room/getRoomReportBaseData")
        report = self.request_json(
            "POST",
            "/api/meeting/room/getRoomReportData",
            data={
                "roomname": "",
                "mrtype": "",
                "equipment": "",
                "currentdate": date,
                "bywhat": "4",
                "curmoment": date,
            },
        )

        # Build booking map per roomid from report["datas"]
        raw_datas = report.get("datas") or []
        bookings_by_room: dict[str, list[dict[str, Any]]] = {}
        if isinstance(raw_datas, list):
            for entry in raw_datas:
                if not isinstance(entry, dict):
                    continue
                rid = str(entry.get("roomid") or entry.get("id") or "")
                info_list = entry.get("info") or []
                if rid:
                    bookings_by_room.setdefault(rid, [])
                    if isinstance(info_list, list):
                        for b in info_list:
                            if isinstance(b, dict):
                                bookings_by_room[rid].append(b)
        elif isinstance(raw_datas, dict):
            for rid, info_list in raw_datas.items():
                if isinstance(info_list, list):
                    bookings_by_room[str(rid)] = [b for b in info_list if isinstance(b, dict)]

        req_start = parse_hm(start) if start else None
        req_end = parse_hm(end) if end else None
        b_filter = (building or "").strip().lower()

        parsed_rooms = []
        raw_rooms = report.get("rooms") or []
        for idx, rm in enumerate(raw_rooms):
            if not isinstance(rm, dict):
                continue
            rid = str(rm.get("id") or "")
            name = clean_html(rm.get("name") or "")
            raw_title = rm.get("title") or ""
            if isinstance(raw_title, list):
                title_items = [clean_html(x) for x in raw_title if x]
                title = " | ".join(title_items)
            else:
                title = clean_html(raw_title)
                title_items = [title] if title else []

            cap = extract_capacity(f"{name} {title}")
            bldg = None
            floor = None
            for item in title_items:
                if "所在大楼:" in item or "所在大楼：" in item:
                    bldg = re.split(r"[:：]", item, maxsplit=1)[1].strip()
                elif "所在楼层:" in item or "所在楼层：" in item:
                    floor = re.split(r"[:：]", item, maxsplit=1)[1].strip()

            # Deduplicate meetings per room from half-hour slot info[] entries
            meetings_map: dict[str, dict[str, Any]] = {}
            occupied_slot_mins: set[int] = set()
            for slot in bookings_by_room.get(rid, []):
                slot_time = str(slot.get("time") or "").strip()
                if ":" in slot_time:
                    try:
                        occupied_slot_mins.add(parse_hm(slot_time))
                    except ValueError:
                        pass

                slot_meetings = slot.get("meetings") or []
                slot_titles = slot.get("title") or []
                for m_idx, mt in enumerate(slot_meetings):
                    if not isinstance(mt, dict):
                        continue
                    mid = str(mt.get("id") or f"{slot_time}_{m_idx}")
                    if mid in meetings_map:
                        continue
                    m_name = clean_html(mt.get("name") or "")
                    m_info: dict[str, Any] = {"id": mid, "name": m_name}
                    t_lines = slot_titles[m_idx] if m_idx < len(slot_titles) and isinstance(slot_titles[m_idx], list) else []
                    for tl in t_lines:
                        if not isinstance(tl, str):
                            continue
                        if tl.startswith("开始时间:") or tl.startswith("开始时间："):
                            m_info["start"] = re.split(r"[:：]", tl, maxsplit=1)[1].strip()
                        elif tl.startswith("结束时间:") or tl.startswith("结束时间："):
                            m_info["end"] = re.split(r"[:：]", tl, maxsplit=1)[1].strip()
                        elif tl.startswith("召集人:") or tl.startswith("召集人："):
                            m_info["caller"] = re.split(r"[:：]", tl, maxsplit=1)[1].strip()
                        elif tl.startswith("应到人数:") or tl.startswith("应到人数："):
                            m_info["attendees"] = re.split(r"[:：]", tl, maxsplit=1)[1].strip()
                    if "start" not in m_info and slot_time:
                        m_info["slot_time"] = slot_time
                    meetings_map[mid] = m_info

            busy_meetings = list(meetings_map.values())

            # Determine availability in [req_start, req_end) using BOTH exact meeting intervals & half-hour slots
            available: bool | None = None
            conflicts: list[dict[str, Any]] = []
            if req_start is not None and req_end is not None:
                available = True
                for mt in busy_meetings:
                    s_str = mt.get("start") or ""
                    e_str = mt.get("end") or ""
                    s_hm = s_str.split(" ")[-1] if " " in s_str else s_str
                    e_hm = e_str.split(" ")[-1] if " " in e_str else e_str
                    # Handle cross-day meetings gracefully
                    s_date = s_str.split(" ")[0] if " " in s_str else date
                    e_date = e_str.split(" ")[0] if " " in e_str else date
                    if ":" in s_hm and ":" in e_hm:
                        s_m = 0 if s_date < date else parse_hm(s_hm)
                        e_m = 24 * 60 if e_date > date else parse_hm(e_hm)
                        if s_m < req_end and e_m > req_start:
                            available = False
                            conflicts.append(mt)
                if available and occupied_slot_mins:
                    for sm in occupied_slot_mins:
                        if req_start <= sm < req_end:
                            available = False
                            conflicts.append({"slot_time": f"{sm // 60:02d}:{sm % 60:02d}"})
                            break

            if b_filter and b_filter not in f"{name} {title}".lower():
                continue

            room_entry: dict[str, Any] = {
                "order": idx,
                "roomid": rid,
                "name": name,
                "building": bldg,
                "floor": floor,
                "capacity": cap,
                "busy_count": len(busy_meetings),
                "busy": busy_meetings,
                "available": available,
            }
            if conflicts:
                room_entry["conflicts"] = conflicts
            parsed_rooms.append(room_entry)

        # Rank recommended candidates if time range was given
        candidates = []
        if req_start is not None and req_end is not None:
            free_rooms = [r for r in parsed_rooms if r["available"]]
            for r in free_rooms:
                cap = r["capacity"]
                if attendees is not None and cap is not None and cap < attendees:
                    continue
                if attendees is not None:
                    # Known capacity >= attendees ranked by closest capacity; unknown capacity last
                    rank_key = (0, cap - attendees, r["order"]) if cap is not None else (1, 999999, r["order"])
                else:
                    rank_key = (0, r["order"]) if cap is not None else (1, r["order"])
                candidates.append((rank_key, r))
            candidates.sort(key=lambda x: x[0])
            ranked = [r for _, r in candidates]

            if check_top > 0 and ranked:
                for cand in ranked[:check_top]:
                    chk = self.request_json(
                        "POST",
                        "/api/meeting/room/chkRoomCanUse",
                        data={
                            "roomid": cand["roomid"],
                            "startTime": start,
                            "endTime": end,
                            "meetingdate": date,
                            "timeType": "day",
                        },
                    )
                    cand["server_chkRoomCanUse"] = chk
        else:
            ranked = []

        return self._wrap(
            "POST /api/meeting/room/getRoomReportData",
            {
                "date": date,
                "requested_window": f"{start}-{end}" if start and end else None,
                "attendees": attendees,
                "create_mode": {
                    "onlyFlowCreate": base.get("onlyFlowCreate"),
                    "canQuickCreate": base.get("canQuickCreate"),
                    "workflowBaseIds": base.get("workflowBaseIds"),
                    "roomConflictType": base.get("roomConflictType"),
                },
                "total_rooms": len(parsed_rooms),
                "recommended_candidates": [
                    {
                        "roomid": r["roomid"],
                        "name": r["name"],
                        "capacity": r["capacity"],
                        "server_chkRoomCanUse": r.get("server_chkRoomCanUse"),
                    }
                    for r in ranked
                ],
                "rooms": parsed_rooms,
            },
        )

    def room_precheck(
        self,
        *,
        room_id: str,
        date: str,
        start: str,
        end: str,
        attendees: int,
        meeting_type: str = "2",
        name: str = "会议室预订预检",
    ) -> dict[str, Any]:
        checks: dict[str, Any] = {}
        checks["chkRoomCanUse"] = self.request_json(
            "POST",
            "/api/meeting/room/chkRoomCanUse",
            data={
                "roomid": str(room_id),
                "startTime": start,
                "endTime": end,
                "meetingdate": date,
                "timeType": "day",
            },
        )
        common_payload = {
            "address": str(room_id),
            "begindate": date,
            "enddate": date,
            "begintime": start,
            "endtime": end,
            "meetingtype": str(meeting_type),
            "totalmember": str(attendees),
            "chrs": str(attendees),
            "name": name,
        }
        for ep in ("chkRoomAttribute", "chkroom"):
            try:
                checks[ep] = self.request_json("POST", f"/api/meeting/base/{ep}", data=common_payload)
            except OAError as e:
                checks[ep] = {"error": str(e)}
        return self._wrap("POST /api/meeting/room/chkRoomCanUse + precheck", checks)

    def meetings(self, date: str) -> dict[str, Any]:
        data = self.request_json("POST", "/api/meeting/calendar/getCalendarList", data={"currentdate": date})
        return self._wrap("POST /api/meeting/calendar/getCalendarList", data)

    def cars(self, date: str) -> dict[str, Any]:
        base = self.request_json("POST", "/api/car/view/getCarReportBaseData")
        data = self.request_json(
            "POST", "/api/car/view/getCarReportData", data={"currentdate": date, "bywhat": "4"}
        )
        return self._wrap(
            "POST /api/car/view/getCarReportData",
            {"date": date, "base": base, "report": data},
        )

    def schedule(self, *, all_cal: bool = False, start: str | None = None, end: str | None = None) -> dict[str, Any]:
        path = "/api/workplan/calendar/AllCalendar" if all_cal else "/api/workplan/calendar/MyCalendar"
        payload = {}
        if start:
            payload["start"] = start
        if end:
            payload["end"] = end
        data = self.request_json("POST", path, data=payload)
        return self._wrap(f"POST {path}", data)

    def docs(
        self,
        mode: str,
        *,
        keyword: str | None = None,
        doc_id: str | None = None,
        page: int = 1,
        page_size: int = 20,
    ) -> dict[str, Any]:
        if mode == "tree":
            data = self.request_json("GET", "/api/doc/doccategory/treeNode")
            return self._wrap("GET /api/doc/doccategory/treeNode", data)

        if mode in ("notice", "rules", "top-notice"):
            mapping = {
                "top-notice": {"fromwhere": "jsonFilter", "eid": "1", "tabid": "2"},
                "rules": {"fromwhere": "jsonFilter", "eid": "87", "tabid": "1"},
                "notice": {"fromwhere": "jsonFilter", "eid": "91", "tabid": "1"},
            }
            res = self.request_json("POST", "/api/doc/more/list", data=mapping[mode])
            sk = res.get("sessionkey") or res.get("datas")
            if not sk:
                return self._wrap("POST /api/doc/more/list", res, status="error")
            tbl = self.fetch_table(sk, page=page, page_size=page_size)
            return self._wrap(f"POST /api/doc/more/list ({mode})", tbl)

        if mode == "search":
            payload = {}
            if keyword:
                payload["docsubject"] = keyword
            res = self.request_json("POST", "/api/doc/searchlist/list", data=payload)
            sk = res.get("sessionkey") or res.get("datas")
            if not sk:
                return self._wrap("POST /api/doc/searchlist/list", res, status="error")
            tbl = self.fetch_table(sk, page=page, page_size=page_size)
            return self._wrap("POST /api/doc/searchlist/list", tbl)

        if mode == "detail":
            if not doc_id:
                raise OAError("docs --mode detail 需要指定 --doc-id")
            basic = self.request_json("POST", "/api/doc/detail/basicInfo", data={"id": str(doc_id)})
            content = self.request_json("POST", "/api/doc/detail/htmlContent", data={"id": str(doc_id)})
            accs = self.request_json("POST", "/api/doc/acc/docAccList", data={"id": str(doc_id)})
            versions = self.request_json("POST", "/api/doc/detail/docVersion", data={"id": str(doc_id)})
            text_body = ""
            if isinstance(content, dict):
                raw_html = content.get("doccontent") or content.get("data") or ""
                text_body = clean_html(raw_html) if isinstance(raw_html, str) else ""
            return self._wrap(
                "POST /api/doc/detail/*",
                {
                    "doc_id": str(doc_id),
                    "basic": basic,
                    "content_text": text_body,
                    "attachments": accs,
                    "versions": versions,
                },
            )
        raise OAError(f"不支持的 docs 模式: {mode}")

    def hr(self, action: str, *, page: int = 1, page_size: int = 20, query: str | None = None) -> dict[str, Any]:
        if action == "online":
            res = self.request_json("POST", "/api/hrm/online/getSearchResult", data={})
            sk = res.get("sessionkey") or res.get("datas")
            return self._wrap("POST /api/hrm/online/getSearchResult", self.fetch_table(sk, page=page, page_size=page_size) if sk else res)
        if action == "birthday":
            res = self.request_json("POST", "/api/hrm/birthdayinfo/getSearchResult", data={})
            sk = res.get("sessionkey") or res.get("datas")
            return self._wrap("POST /api/hrm/birthdayinfo/getSearchResult", self.fetch_table(sk, page=page, page_size=page_size) if sk else res)
        if action == "rewards":
            res = self.request_json("POST", "/api/hrm/rewardsrecord/getSearchResult", data={})
            sk = res.get("sessionkey") or res.get("datas")
            return self._wrap("POST /api/hrm/rewardsrecord/getSearchResult", self.fetch_table(sk, page=page, page_size=page_size) if sk else res)
        if action == "org":
            data = self.request_json("POST", "/api/hrm/base/getHrmResourceTree", data={"keyword": query or ""})
            return self._wrap("POST /api/hrm/base/getHrmResourceTree", data)
        if action == "salary":
            right = self.request_json("POST", "/api/hrm/finance/getHasRight")
            need_pwd = self.request_json("POST", "/api/hrm/finance/isNeedSecondPwdVerify")
            if isinstance(need_pwd, dict) and (need_pwd.get("isNeedVerify") or need_pwd.get("needVerify") or need_pwd.get("status") is True):
                return self._wrap(
                    "POST /api/hrm/finance/isNeedSecondPwdVerify",
                    {"hasRight": right, "secondPwdCheck": need_pwd, "message": "查看工资需要二次密码校验，请人工处理"},
                    status="needs_user_action",
                )
            fields = self.request_json("POST", "/api/hrm/finance/getHrmFinanceFields")
            logs = self.request_json("POST", "/api/hrm/finance/getHrmResourceSalaryLog")
            return self._wrap("POST /api/hrm/finance/*", {"hasRight": right, "fields": fields, "logs": logs})
        raise OAError(f"不支持的 hr 动作: {action}")

    def request_text(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        data: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        retry_auth: bool = True,
    ) -> str:
        """Fetch same-origin text resource (HTML/JS/JSP/moduleConfig) with auth retry."""
        if not self._logged_in:
            self.login()
        resp = self._raw_request(method, path, params=params, data=data, headers=headers)
        if self._looks_like_login_redirect(resp):
            if retry_auth:
                self.login()
                return self.request_text(
                    method, path, params=params, data=data, headers=headers, retry_auth=False
                )
            raise OAError(
                "会话已失效且重新登录失败，请通过 ask_user 获取 OA 账号和密码并更新 user.json",
                status="needs_user_action",
                auth_action="ask_user_credentials",
            )
        if resp.status_code >= 400:
            raise OAError(f"HTTP {resp.status_code} ({path})")
        return resp.text

    def raw_api(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        json_body: Any = None,
        headers: dict[str, str] | None = None,
        raw_text: bool = False,
        max_chars: int = 12000,
        as_table: bool = False,
        page: int = 1,
        page_size: int = 20,
        all_pages: bool = False,
        max_rows: int = 200,
    ) -> dict[str, Any]:
        m = method.upper()
        if raw_text:
            txt = self.request_text(m, path, params=params if m == "GET" else None, data=None if m == "GET" else params, headers=headers)
            return self._wrap(
                f"{m} {path}",
                {
                    "length": len(txt),
                    "truncated": len(txt) > max_chars,
                    "text": txt[:max_chars],
                },
            )
        if m == "GET":
            res = self.request_json("GET", path, params=params, headers=headers)
        else:
            res = self.request_json(
                m,
                path,
                data=None if json_body is not None else params,
                json_body=json_body,
                headers=headers,
            )
        if as_table and isinstance(res, dict):
            key = res.get("sessionkey") or res.get("dataKey") or res.get("datas")
            if isinstance(key, str) and key:
                return self._wrap(
                    f"{m} {path}",
                    self.fetch_table(
                        key,
                        page=page,
                        page_size=page_size,
                        all_pages=all_pages,
                        max_rows=max_rows,
                    ),
                )
        return self._wrap(f"{m} {path}", res)

    def discover(
        self,
        mode: str,
        *,
        search: str | None = None,
        path: str | None = None,
        max_hits: int = 80,
    ) -> dict[str, Any]:
        """Dynamic read-only discovery for uncataloged OA modules, menus, routes, and static JS/JSP APIs."""
        kw = (search or "").strip().lower()

        if mode == "menus":
            raw = self.request_json("GET", "/api/portal/menu/getFrontEndMenu?withPortal=1&isLoadAll=1")
            roots = raw if isinstance(raw, list) else raw.get("data") or raw.get("menus") or []
            flat: list[dict[str, Any]] = []

            def walk(nodes: Any, trail: list[str]) -> None:
                if not isinstance(nodes, list):
                    return
                for n in nodes:
                    if not isinstance(n, dict):
                        continue
                    name = clean_html(n.get("name") or "")
                    route = str(n.get("routeurl") or n.get("url") or "")
                    cur_trail = trail + ([name] if name else [])
                    full_path = " > ".join(cur_trail)
                    hay = f"{full_path} {route} {n.get('id') or n.get('infoId') or ''}".lower()
                    if not kw or kw in hay:
                        entry: dict[str, Any] = {
                            "id": n.get("id") or n.get("infoId"),
                            "path": full_path,
                            "route": route,
                        }
                        for pkey in ("customid", "reportid", "workflowid", "eid"):
                            m = re.search(rf"[?&]{pkey}=(-?\d+)", route, re.IGNORECASE)
                            if m:
                                entry[pkey] = m.group(1)
                        flat.append(entry)
                    walk(n.get("child") or n.get("children"), cur_trail)

            walk(roots, [])
            return self._wrap(
                "GET /api/portal/menu/getFrontEndMenu",
                {"search": search, "total": len(flat), "returned": min(len(flat), max_hits), "truncated": len(flat) > max_hits, "items": flat[:max_hits]},
            )

        if mode == "modules":
            txt = self.request_text("GET", "/spa/moduleConfig.js")
            lines = txt.splitlines()
            hits = []
            for idx, line in enumerate(lines, start=1):
                if not kw or kw in line.lower():
                    s = line.strip()
                    if s:
                        hits.append({"line": idx, "text": s[:240]})
                        if len(hits) >= max_hits:
                            break
            return self._wrap(
                "GET /spa/moduleConfig.js",
                {"search": search, "total_lines": len(lines), "returned": len(hits), "matches": hits},
            )

        if mode == "quick-search":
            data = self.request_json("GET", "/api/portal/quickSearch/getQuickSearchTypes")
            return self._wrap("GET /api/portal/quickSearch/getQuickSearchTypes", data)

        if mode == "probe":
            if not path:
                raise OAError("discover --mode probe 必须指定 --path（同源 HTML/JS/JSP 路径）")
            txt = self.request_text("GET", path)
            api_paths = sorted(set(re.findall(r"/api/[A-Za-z0-9_./-]+", txt)))
            spa_assets = sorted(set(re.findall(r"/(?:spa|wui|meeting|car|workflow|hrm|doc)/[A-Za-z0-9_./-]+\.(?:js|jsp|html)", txt)))
            if kw:
                api_paths = [a for a in api_paths if kw in a.lower()]
                spa_assets = [a for a in spa_assets if kw in a.lower()]
            snippets = []
            if kw:
                for m in re.finditer(re.escape(kw), txt, re.IGNORECASE):
                    s = max(0, m.start() - 80)
                    e = min(len(txt), m.end() + 120)
                    snippets.append(WS_RE.sub(" ", txt[s:e]).strip())
                    if len(snippets) >= 20:
                        break
            return self._wrap(
                f"GET {path}",
                {
                    "path": path,
                    "length": len(txt),
                    "search": search,
                    "api_endpoints": api_paths[:max_hits],
                    "asset_refs": spa_assets[:max_hits],
                    "keyword_snippets": snippets,
                },
            )

        raise OAError(f"不支持的 discover 模式: {mode}")

    def _wrap(self, source: str, data: Any, status: str = "ok") -> dict[str, Any]:
        return {
            "status": status,
            "instance": self.base_url,
            "timezone": "Asia/Shanghai",
            "queried_at": now_shanghai_iso(),
            "source": source,
            "data": data,
        }


def save_credentials(
    *,
    username: str,
    password: str,
    base_url: str | None = None,
    language_id: str | None = None,
    profile_name: str | None = None,
    verify: bool = False,
    timeout: int = 20,
) -> dict[str, Any]:
    """Save or update OA credentials in same-directory user.json without echoing secrets."""
    user_s = str(username or "").strip()
    pass_s = str(password or "")
    if not user_s or not pass_s:
        raise OAError(
            "username 与 password 不能为空",
            status="needs_user_action",
            auth_action="ask_user_credentials",
        )

    cfg_path = SKILL_ROOT / "user.json"
    existing: dict[str, Any] = {}
    if cfg_path.exists():
        try:
            loaded = json.loads(cfg_path.read_text(encoding="utf-8-sig"))
            if isinstance(loaded, dict):
                existing = loaded
        except Exception:
            existing = {}

    default_url = "http://oa.ioply.cn:3308"
    if "profiles" in existing and isinstance(existing["profiles"], list):
        target_profile = profile_name or "default"
        updated = False
        for p in existing["profiles"]:
            if isinstance(p, dict) and p.get("profile_name") == target_profile:
                p["base_url"] = (base_url or p.get("base_url") or default_url).rstrip("/")
                p["username"] = user_s
                p["password"] = pass_s
                p["language_id"] = str(language_id or p.get("language_id") or "7")
                updated = True
                final_url = p["base_url"]
                break
        if not updated:
            final_url = (base_url or default_url).rstrip("/")
            existing["profiles"].append(
                {
                    "profile_name": target_profile,
                    "base_url": final_url,
                    "username": user_s,
                    "password": pass_s,
                    "language_id": str(language_id or "7"),
                }
            )
        to_write = existing
    else:
        final_url = (base_url or existing.get("base_url") or default_url).rstrip("/")
        target_profile = profile_name or existing.get("profile_name") or "default"
        to_write = {
            **existing,
            "profile_name": target_profile,
            "base_url": final_url,
            "username": user_s,
            "password": pass_s,
            "language_id": str(language_id or existing.get("language_id") or "7"),
        }

    cfg_path.write_text(json.dumps(to_write, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    result: dict[str, Any] = {
        "status": "ok",
        "instance": final_url,
        "timezone": "Asia/Shanghai",
        "queried_at": now_shanghai_iso(),
        "source": "local:user.json",
        "data": {
            "saved": True,
            "file": "user.json",
            "profile_name": target_profile,
            "base_url": final_url,
        },
    }
    if verify:
        client = OAClient(profile=profile_name, timeout=timeout)
        who = client.whoami()
        result["data"]["verified"] = True
        result["data"]["user"] = who.get("data")
    return result


# -------------------- Offline local workflow lookup --------------------


def local_wf_lookup(wf_id: str | None = None, search: str | None = None) -> dict[str, Any]:
    """Zero-network instant lookup of workflow form specs from local split reference files."""
    if not WORKFLOWS_DIR.exists():
        return {"status": "not_found", "message": f"未找到目录 {WORKFLOWS_DIR}"}

    matches = []
    kw = (search or "").strip().lower()
    target_id = str(wf_id).strip() if wf_id else None

    for md_file in sorted(WORKFLOWS_DIR.glob("*.md")):
        lines = md_file.read_text(encoding="utf-8").splitlines()
        cur_header = None
        cur_start = 0
        sections: list[tuple[str, int, int]] = []
        for i, line in enumerate(lines, start=1):
            if line.startswith("### ["):
                if cur_header is not None:
                    sections.append((cur_header, cur_start, i - 1))
                cur_header = line
                cur_start = i
        if cur_header is not None:
            sections.append((cur_header, cur_start, len(lines)))

        for hdr, s_line, e_line in sections:
            m = re.match(r"^### \[(\d+)\]\s*(.+)$", hdr)
            if not m:
                continue
            wid, wname = m.group(1), m.group(2).strip()
            hit = (target_id and wid == target_id) or (kw and (kw in wname.lower() or kw == wid))
            if hit or (not target_id and not kw):
                entry: dict[str, Any] = {
                    "workflowid": wid,
                    "name": wname,
                    "file": f"references/workflows/{md_file.name}",
                    "lines": f"{s_line}-{e_line}",
                }
                if target_id or (kw and len(matches) < 3):
                    entry["content"] = "\n".join(lines[s_line - 1 : e_line])
                matches.append(entry)

    return {
        "status": "ok" if matches else "not_found",
        "source": "local:references/workflows/*.md",
        "count": len(matches),
        "matches": matches,
    }


# -------------------- Batch dispatcher --------------------


def dispatch_batch_op(client: OAClient, op: dict[str, Any]) -> dict[str, Any]:
    cmd = op.get("cmd")
    args = op.get("args") or {}
    if cmd == "whoami":
        return client.whoami()
    if cmd == "menus":
        return client.menus()
    if cmd == "wf-list":
        return client.wf_list(search=args.get("search"))
    if cmd == "wf-counts":
        return client.wf_counts()
    if cmd == "wf-tasks":
        return client.wf_tasks(
            scope=args.get("scope", "doing"),
            page=int(args.get("page", 1)),
            page_size=int(args.get("page_size", 20)),
            all_pages=bool(args.get("all_pages", False)),
            max_rows=int(args.get("max_rows", 200)),
            extra_params=args.get("extra_params"),
        )
    if cmd == "wf-form":
        return client.wf_form(
            args["wf"],
            request_id=args.get("req", -1),
            node_id=args.get("node", ""),
            include_hidden=bool(args.get("include_hidden", False)),
        )
    if cmd == "cube":
        alias = args.get("alias")
        extra = None
        if alias:
            if alias not in CUBE_ALIASES:
                raise OAError(f"未知建模档案别名: {alias}")
            cid = CUBE_ALIASES[alias]["id"]
            extra = CUBE_ALIASES[alias].get("extra")
        else:
            cid = args["id"]
        return client.cube(
            cid,
            filters=args.get("filters"),
            page=int(args.get("page", 1)),
            page_size=int(args.get("page_size", 20)),
            all_pages=bool(args.get("all_pages", False)),
            max_rows=int(args.get("max_rows", 200)),
            conditions_only=bool(args.get("conditions", False)),
            extra=extra,
        )
    if cmd == "kq":
        return client.kq(
            month=args.get("month"),
            date=args.get("date"),
            calendar=bool(args.get("calendar", False)),
            raw_punch=bool(args.get("raw_punch", False)),
            balance=bool(args.get("balance", False)),
            resource_id=args.get("resource_id"),
        )
    if cmd == "rooms":
        return client.rooms(
            args["date"],
            start=args.get("start"),
            end=args.get("end"),
            attendees=int(args["attendees"]) if args.get("attendees") is not None else None,
            building=args.get("building"),
            check_top=int(args.get("check_top", 0)),
        )
    if cmd == "meetings":
        return client.meetings(args["date"])
    if cmd == "cars":
        return client.cars(args["date"])
    if cmd == "schedule":
        return client.schedule(all_cal=bool(args.get("all", False)), start=args.get("start"), end=args.get("end"))
    if cmd == "docs":
        return client.docs(
            args.get("mode", "notice"),
            keyword=args.get("keyword"),
            doc_id=args.get("doc_id"),
            page=int(args.get("page", 1)),
            page_size=int(args.get("page_size", 20)),
        )
    if cmd == "hr":
        return client.hr(
            args.get("action", "online"),
            page=int(args.get("page", 1)),
            page_size=int(args.get("page_size", 20)),
            query=args.get("query"),
        )
    if cmd == "api":
        return client.raw_api(
            args.get("method", "GET"),
            args["path"],
            params=args.get("params"),
            json_body=args.get("json_body"),
            headers=args.get("headers"),
            raw_text=bool(args.get("raw_text", False)),
            max_chars=int(args.get("max_chars", 12000)),
            as_table=bool(args.get("table", False)),
            page=int(args.get("page", 1)),
            page_size=int(args.get("page_size", 20)),
            all_pages=bool(args.get("all_pages", False)),
            max_rows=int(args.get("max_rows", 200)),
        )
    if cmd == "discover":
        return client.discover(
            args.get("mode", "menus"),
            search=args.get("search"),
            path=args.get("path"),
            max_hits=int(args.get("max_hits", 80)),
        )
    raise OAError(f"batch 不支持的只读命令: {cmd}")


# -------------------- CLI Parser --------------------


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="ioply-oa 直连 HTTP 客户端")
    p.add_argument("--profile", help="user.json 中的 profile_name（多账号时使用）")
    p.add_argument("--timeout", type=int, default=20, help="HTTP 超时秒数（默认 20）")
    p.add_argument("--pretty", action="store_true", help="格式化缩进输出 JSON")

    sub = p.add_subparsers(dest="command", required=True)

    sub.add_parser("whoami", help="查看当前登录用户信息")
    sub.add_parser("menus", help="查看前台模块菜单摘要")

    sp = sub.add_parser("save-creds", help="保存从 ask_user 获取的账号密码到同目录 user.json（不回显密码）")
    sp.add_argument("--username", help="OA 登录账号")
    sp.add_argument("--password", help="OA 登录密码")
    sp.add_argument("--base-url", help="OA 根地址（默认沿用已有值或 http://oa.ioply.cn:3308）")
    sp.add_argument("--language-id", help="语言 ID（默认 7）")
    sp.add_argument("--stdin-json", action="store_true", help="从 stdin 读取 {\"username\",\"password\",...}，避免命令行引号转义")
    sp.add_argument("--verify", action="store_true", help="保存后立即校验登录并返回 whoami")

    sp = sub.add_parser("wf-list", help="获取可发起审批流程目录")
    sp.add_argument("--search", help="按名称/分类/ID 过滤")

    sub.add_parser("wf-counts", help="获取待办分类统计")

    sp = sub.add_parser("wf-tasks", help="查询待办/已办/我的请求/关注/督办")
    sp.add_argument("--scope", choices=["doing", "done", "mine", "attention", "supervise"], default="doing")
    sp.add_argument("--page", type=int, default=1)
    sp.add_argument("--page-size", type=int, default=20)
    sp.add_argument("--all", dest="all_pages", action="store_true")
    sp.add_argument("--max-rows", type=int, default=200)
    sp.add_argument("--extra-json", help="额外筛选参数 JSON")

    sp = sub.add_parser("wf-form", help="只读加载流程表单、按钮、二次认证与日志")
    sp.add_argument("--wf", required=True, help="workflowid")
    sp.add_argument("--req", default="-1", help="requestid（新建传 -1）")
    sp.add_argument("--node", default="", help="nodeid")
    sp.add_argument("--include-hidden", action="store_true")
    sp.add_argument("--raw", action="store_true")

    sp = sub.add_parser("wf-submit", help="流程申请/审批预检(--dry-run)或确认提交(--confirm)")
    sp.add_argument("--wf", required=True, help="workflowid")
    sp.add_argument("--req", default="-1", help="requestid（新建 -1，草稿/审批填真实 ID）")
    sp.add_argument("--node", default="", help="nodeid")
    sp.add_argument("--src", default="submit", choices=["submit", "save", "reject"])
    sp.add_argument("--fields-json", required=True, help="主表字段 JSON（支持 fieldID 或 fieldname，@file 或 -）")
    sp.add_argument("--details-json", help="明细表 JSON，如 {\"detail_1\": [{...}]}")
    sp.add_argument("--remark", default="", help="审批/签字意见")
    sp.add_argument("--force-readonly", action="store_true")
    sp.add_argument("--pre-update-meeting-ck", action="store_true", help="wf=201 确认提交前调用 updateCkIsck")
    mode_grp = sp.add_mutually_exclusive_group()
    mode_grp.add_argument("--dry-run", action="store_true", default=True, help="默认仅做校验与摘要预览")
    mode_grp.add_argument("--confirm", action="store_true", help="获用户明确确认后执行真实提交")

    sp = sub.add_parser("cube", help="查询建模档案（合同/项目/预算/知识产权/固定资产）")
    grp = sp.add_mutually_exclusive_group(required=True)
    grp.add_argument("--id", type=int, help="建模查询 customid")
    grp.add_argument("--alias", choices=sorted(CUBE_ALIASES.keys()), help="常用档案快捷别名")
    sp.add_argument("--filters-json", help="筛选条件 JSON，如 {\"con_7071\": \"...\"}")
    sp.add_argument("--page", type=int, default=1)
    sp.add_argument("--page-size", type=int, default=20)
    sp.add_argument("--all", dest="all_pages", action="store_true")
    sp.add_argument("--max-rows", type=int, default=200)
    sp.add_argument("--conditions", action="store_true", help="仅返回筛选条件与权限状态")

    sp = sub.add_parser("kq", help="查询月度考勤、月历、指定日打卡及报表权限")
    sp.add_argument("--month", help="YYYY-MM，默认当月")
    sp.add_argument("--date", help="YYYY-MM-DD，查指定日打卡")
    sp.add_argument("--calendar", action="store_true", help="同时拉取考勤月历")
    sp.add_argument("--raw-punch", action="store_true", help="检查原始打卡权限")
    sp.add_argument("--balance", action="store_true", help="检查假期余额权限")
    sp.add_argument("--resource-id", help="仅明确指定且有权限时传入")

    sp = sub.add_parser("rooms", help="查询会议室占用并按容量智能排序推荐")
    sp.add_argument("--date", required=True, help="YYYY-MM-DD")
    sp.add_argument("--start", help="开始时间 HH:mm")
    sp.add_argument("--end", help="结束时间 HH:mm")
    sp.add_argument("--attendees", type=int, help="参会人数")
    sp.add_argument("--building", help="楼宇/名称过滤，如 4号楼 / 5号楼 / 湖滨 / 4#B3")
    sp.add_argument("--check-top", type=int, default=0, help="对前 N 个候选调用服务端 chkRoomCanUse 校验")

    sp = sub.add_parser("room-precheck", help="执行会议室预订只读预检链")
    sp.add_argument("--room-id", required=True)
    sp.add_argument("--date", required=True)
    sp.add_argument("--start", required=True)
    sp.add_argument("--end", required=True)
    sp.add_argument("--attendees", type=int, required=True)
    sp.add_argument("--meeting-type", default="2")
    sp.add_argument("--name", default="会议室预订预检")

    sp = sub.add_parser("meetings", help="查看指定日期的会议日历")
    sp.add_argument("--date", required=True, help="YYYY-MM-DD")

    sp = sub.add_parser("cars", help="查看指定日期公车占用情况")
    sp.add_argument("--date", required=True, help="YYYY-MM-DD")

    sp = sub.add_parser("schedule", help="查询个人/全部日程")
    sp.add_argument("--all", dest="all_cal", action="store_true")
    sp.add_argument("--start", help="YYYY-MM-DD")
    sp.add_argument("--end", help="YYYY-MM-DD")

    sp = sub.add_parser("docs", help="查询公告、规章制度、文档目录树、搜索及详情")
    sp.add_argument("--mode", choices=["notice", "rules", "top-notice", "tree", "search", "detail"], required=True)
    sp.add_argument("--keyword", help="搜索关键词")
    sp.add_argument("--doc-id", help="文档 ID（detail 模式必填）")
    sp.add_argument("--page", type=int, default=1)
    sp.add_argument("--page-size", type=int, default=20)

    sp = sub.add_parser("hr", help="人事与通讯录查询")
    sp.add_argument("--action", choices=["online", "birthday", "org", "salary", "rewards"], required=True)
    sp.add_argument("--query", help="组织/人员检索关键词")
    sp.add_argument("--page", type=int, default=1)
    sp.add_argument("--page-size", type=int, default=20)

    sp = sub.add_parser("api", help="调用任意同源接口（支持自定义方法/头、纯文本资源、两段式分页拉取）")
    sp.add_argument("--method", default="GET", choices=["GET", "POST", "PUT", "DELETE"])
    sp.add_argument("--path", required=True)
    sp.add_argument("--params-json", help="查询/表单参数 JSON（支持 @file 或 -）")
    sp.add_argument("--json-body", help="JSON 请求体（支持 @file 或 -）")
    sp.add_argument("--headers-json", help="附加请求头 JSON")
    sp.add_argument("--raw-text", action="store_true", help="按纯文本返回同源 HTML/JS/JSP 资源")
    sp.add_argument("--max-chars", type=int, default=12000, help="raw-text 最大返回字符数")
    sp.add_argument("--table", action="store_true", help="自动按 sessionkey/dataKey/datas 拉取两段式分页表")
    sp.add_argument("--page", type=int, default=1)
    sp.add_argument("--page-size", type=int, default=20)
    sp.add_argument("--all", dest="all_pages", action="store_true")
    sp.add_argument("--max-rows", type=int, default=200)

    sp = sub.add_parser("discover", help="动态发现未收录的菜单、模块、静态 JS/JSP 接口线索（纯 HTTP 只读）")
    sp.add_argument("--mode", choices=["menus", "modules", "probe", "quick-search"], required=True)
    sp.add_argument("--search", help="按关键词过滤菜单/模块/接口/代码片段")
    sp.add_argument("--path", help="probe 模式要静态分析的同源 HTML/JS/JSP 路径")
    sp.add_argument("--max-hits", type=int, default=80)

    sp = sub.add_parser("local-wf", help="离线毫秒检索本地 53 条流程表单手册")
    sp.add_argument("--id", help="精确 workflowid")
    sp.add_argument("--search", help="关键词搜索")

    sp = sub.add_parser("batch", help="单次登录并发执行多条只读查询")
    sp.add_argument("--ops", required=True, help="JSON 数组（或 @file / -），每项含 name, cmd, args")
    sp.add_argument("--workers", type=int, default=4, help="并发线程数（默认 4）")

    return p


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()

    try:
        if args.command == "local-wf":
            out = local_wf_lookup(wf_id=args.id, search=args.search)
        elif args.command == "save-creds":
            if args.stdin_json:
                creds = load_json_arg("-")
                if not isinstance(creds, dict):
                    raise OAError("save-creds --stdin-json 需要 JSON 对象")
                u = creds.get("username") or args.username or ""
                pw = creds.get("password") or args.password or ""
                bu = creds.get("base_url") or args.base_url
                lid = creds.get("language_id") or args.language_id
                pn = creds.get("profile_name") or args.profile
            else:
                u = args.username or ""
                pw = args.password or ""
                bu = args.base_url
                lid = args.language_id
                pn = args.profile
            out = save_credentials(
                username=u,
                password=pw,
                base_url=bu,
                language_id=lid,
                profile_name=pn,
                verify=args.verify,
                timeout=args.timeout,
            )
        else:
            client = OAClient(profile=args.profile, timeout=args.timeout)
            cmd = args.command
            if cmd == "whoami":
                out = client.whoami()
            elif cmd == "menus":
                out = client.menus()
            elif cmd == "wf-list":
                out = client.wf_list(search=args.search)
            elif cmd == "wf-counts":
                out = client.wf_counts()
            elif cmd == "wf-tasks":
                out = client.wf_tasks(
                    scope=args.scope,
                    page=args.page,
                    page_size=args.page_size,
                    all_pages=args.all_pages,
                    max_rows=args.max_rows,
                    extra_params=load_json_arg(args.extra_json) if args.extra_json else None,
                )
            elif cmd == "wf-form":
                out = client.wf_form(
                    args.wf,
                    request_id=args.req,
                    node_id=args.node,
                    include_hidden=args.include_hidden,
                    raw=args.raw,
                )
            elif cmd == "wf-submit":
                out = client.wf_submit(
                    args.wf,
                    fields=load_json_arg(args.fields_json),
                    details=load_json_arg(args.details_json) if args.details_json else None,
                    request_id=args.req,
                    node_id=args.node,
                    src=args.src,
                    remark=args.remark,
                    confirm=bool(args.confirm),
                    force_readonly=args.force_readonly,
                    pre_update_meeting_ck=args.pre_update_meeting_ck,
                )
            elif cmd == "cube":
                if args.alias:
                    meta = CUBE_ALIASES[args.alias]
                    cid = meta["id"]
                    extra = meta.get("extra")
                else:
                    cid = args.id
                    extra = None
                out = client.cube(
                    cid,
                    filters=load_json_arg(args.filters_json) if args.filters_json else None,
                    page=args.page,
                    page_size=args.page_size,
                    all_pages=args.all_pages,
                    max_rows=args.max_rows,
                    conditions_only=args.conditions,
                    extra=extra,
                )
            elif cmd == "kq":
                out = client.kq(
                    month=args.month,
                    date=args.date,
                    calendar=args.calendar,
                    raw_punch=args.raw_punch,
                    balance=args.balance,
                    resource_id=args.resource_id,
                )
            elif cmd == "rooms":
                out = client.rooms(
                    args.date,
                    start=args.start,
                    end=args.end,
                    attendees=args.attendees,
                    building=args.building,
                    check_top=args.check_top,
                )
            elif cmd == "room-precheck":
                out = client.room_precheck(
                    room_id=args.room_id,
                    date=args.date,
                    start=args.start,
                    end=args.end,
                    attendees=args.attendees,
                    meeting_type=args.meeting_type,
                    name=args.name,
                )
            elif cmd == "meetings":
                out = client.meetings(args.date)
            elif cmd == "cars":
                out = client.cars(args.date)
            elif cmd == "schedule":
                out = client.schedule(all_cal=args.all_cal, start=args.start, end=args.end)
            elif cmd == "docs":
                out = client.docs(
                    args.mode,
                    keyword=args.keyword,
                    doc_id=args.doc_id,
                    page=args.page,
                    page_size=args.page_size,
                )
            elif cmd == "hr":
                out = client.hr(args.action, page=args.page, page_size=args.page_size, query=args.query)
            elif cmd == "api":
                out = client.raw_api(
                    args.method,
                    args.path,
                    params=load_json_arg(args.params_json) if args.params_json else None,
                    json_body=load_json_arg(args.json_body) if args.json_body else None,
                    headers=load_json_arg(args.headers_json) if args.headers_json else None,
                    raw_text=args.raw_text,
                    max_chars=args.max_chars,
                    as_table=args.table,
                    page=args.page,
                    page_size=args.page_size,
                    all_pages=args.all_pages,
                    max_rows=args.max_rows,
                )
            elif cmd == "discover":
                out = client.discover(
                    args.mode,
                    search=args.search,
                    path=args.path,
                    max_hits=args.max_hits,
                )
            elif cmd == "batch":
                ops = load_json_arg(args.ops)
                if not isinstance(ops, list):
                    raise OAError("batch --ops 必须是 JSON 数组")
                client.login()
                results: dict[str, Any] = {}
                max_workers = max(1, min(args.workers, len(ops), 6))
                with ThreadPoolExecutor(max_workers=max_workers) as pool:
                    fut_map = {}
                    for i, op in enumerate(ops):
                        label = str(op.get("name") or f"{op.get('cmd', 'op')}_{i}")
                        worker_client = client.clone_session_client()
                        fut_map[pool.submit(dispatch_batch_op, worker_client, op)] = label
                    for fut in as_completed(fut_map):
                        label = fut_map[fut]
                        try:
                            results[label] = fut.result()
                        except OAError as e:
                            results[label] = {"status": e.status, "error": str(e)}
                        except Exception as e:
                            results[label] = {"status": "error", "error": str(e)}
                out = {
                    "status": "ok",
                    "instance": client.base_url,
                    "timezone": "Asia/Shanghai",
                    "queried_at": now_shanghai_iso(),
                    "batch_count": len(ops),
                    "results": results,
                }
            else:
                raise OAError(f"未知命令: {cmd}")
    except OAError as exc:
        out = {
            "status": exc.status,
            "timezone": "Asia/Shanghai",
            "queried_at": now_shanghai_iso(),
            "error": str(exc),
        }
        if exc.auth_action:
            out["auth_action"] = exc.auth_action
        print(json.dumps(out, ensure_ascii=False, indent=2 if args.pretty else None))
        return 1
    except Exception as exc:
        out = {
            "status": "error",
            "timezone": "Asia/Shanghai",
            "queried_at": now_shanghai_iso(),
            "error": str(exc),
        }
        print(json.dumps(out, ensure_ascii=False, indent=2 if args.pretty else None))
        return 1

    print(json.dumps(out, ensure_ascii=False, indent=2 if args.pretty else None))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
