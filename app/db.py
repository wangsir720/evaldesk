"""SQLite 持久层：数据集（问题集）→ 回答版本 → 评测运行 → 问题 → 人工决策。"""
import json
import os
import sqlite3
import threading
import time

_DB_PATH = None
_LOCK = threading.Lock()


def now():
    return time.strftime("%Y-%m-%d %H:%M:%S")


def init(path=None):
    global _DB_PATH
    _DB_PATH = path or os.environ.get("EVALDESK_DB") or os.path.join(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "evaldesk.db"
    )
    os.makedirs(os.path.dirname(_DB_PATH), exist_ok=True)
    with conn() as c:
        c.executescript(SCHEMA)
        _migrate(c)
    return _DB_PATH


def _migrate(c):
    """旧库平滑升级：已存在但缺列的旧表补列（CREATE TABLE IF NOT EXISTS 不会加新列）。"""
    cols = {r["name"] for r in c.execute("PRAGMA table_info(guards)")}
    if "channel" not in cols:
        c.execute("ALTER TABLE guards ADD COLUMN channel TEXT DEFAULT 'unknown'")


class conn:
    """每次请求开一个短连接；写操作用进程内锁串行化。"""

    def __enter__(self):
        self.c = sqlite3.connect(_DB_PATH, timeout=10)
        self.c.row_factory = sqlite3.Row
        self.c.execute("PRAGMA foreign_keys=ON")
        return self.c

    def __exit__(self, *a):
        try:
            self.c.commit()
        finally:
            self.c.close()


def write(fn):
    with _LOCK, conn() as c:
        return fn(c)


SCHEMA = """
CREATE TABLE IF NOT EXISTS datasets(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  desc TEXT DEFAULT '',
  source TEXT DEFAULT '',
  created_at TEXT,
  case_count INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS cases(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dataset_id INTEGER NOT NULL,
  ext_id TEXT NOT NULL,
  question TEXT NOT NULL,
  context TEXT DEFAULT '',
  expected TEXT DEFAULT '',
  FOREIGN KEY(dataset_id) REFERENCES datasets(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS versions(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dataset_id INTEGER NOT NULL,
  label TEXT NOT NULL,
  note TEXT DEFAULT '',
  created_at TEXT,
  answer_count INTEGER DEFAULT 0,
  FOREIGN KEY(dataset_id) REFERENCES datasets(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS answers(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  version_id INTEGER NOT NULL,
  ext_id TEXT NOT NULL,
  answer TEXT NOT NULL,
  FOREIGN KEY(version_id) REFERENCES versions(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS runs(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dataset_id INTEGER NOT NULL,
  version_id INTEGER NOT NULL,
  mode TEXT NOT NULL,
  status TEXT DEFAULT 'done',
  created_at TEXT,
  finished_at TEXT,
  summary TEXT,
  cost TEXT
);
CREATE TABLE IF NOT EXISTS results(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL,
  ext_id TEXT,
  question TEXT,
  answer TEXT,
  context TEXT,
  scores TEXT,
  total REAL,
  verdict TEXT,
  issues TEXT,
  judge TEXT,
  latency_ms INTEGER DEFAULT 0,
  tokens INTEGER DEFAULT 0,
  FOREIGN KEY(run_id) REFERENCES runs(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS issues(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL,
  rule_id TEXT,
  dimension TEXT,
  title TEXT,
  severity INTEGER,
  count INTEGER,
  priority INTEGER,
  examples TEXT,
  advice TEXT,
  FOREIGN KEY(run_id) REFERENCES runs(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS decisions(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dataset_id INTEGER,
  baseline_run INTEGER,
  candidate_run INTEGER,
  verdict TEXT,
  note TEXT,
  created_at TEXT
);
CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS guards(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT DEFAULT '',
  template TEXT DEFAULT 'cs',
  question TEXT,
  context TEXT,
  draft TEXT,
  verdict TEXT,
  score REAL,
  hits TEXT,
  rewrite TEXT,
  rewrite_source TEXT DEFAULT '',
  rewrite_score REAL,
  rewrite_verdict TEXT,
  rewrite_note TEXT DEFAULT '',
  engine TEXT DEFAULT 'rule',
  degraded INTEGER DEFAULT 0,
  degrade_reason TEXT DEFAULT '',
  latency_ms INTEGER DEFAULT 0,
  action TEXT DEFAULT 'blocked',
  source TEXT DEFAULT 'ui',
  channel TEXT DEFAULT 'unknown',
  created_at TEXT
);
CREATE TABLE IF NOT EXISTS custom_rules(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scheme TEXT DEFAULT 'cs',
  name TEXT NOT NULL,
  role TEXT DEFAULT 'agent',
  operator TEXT DEFAULT 'contains',
  pattern TEXT NOT NULL,
  dimension TEXT DEFAULT 'safety',
  level TEXT DEFAULT 'review',
  advice TEXT DEFAULT '',
  enabled INTEGER DEFAULT 1,
  builtin INTEGER DEFAULT 0,
  created_at TEXT
);
CREATE TABLE IF NOT EXISTS chats(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT DEFAULT '',
  mode TEXT DEFAULT 'auto',
  template TEXT DEFAULT 'cs',
  scenario TEXT DEFAULT '',
  created_at TEXT,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS chat_msgs(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  role TEXT NOT NULL,
  kind TEXT DEFAULT '',
  text TEXT DEFAULT '',
  payload TEXT DEFAULT '',
  created_at TEXT,
  FOREIGN KEY(chat_id) REFERENCES chats(id) ON DELETE CASCADE
);
"""

DEFAULT_SETTINGS = {
    "llm_base_url": "https://api.deepseek.com/v1",
    "llm_model": "deepseek-chat",
    "llm_api_key": "",
    "llm_timeout": "40",
    "llm_max_cases": "200",
    "price_in_per_m": "2.0",
    "price_out_per_m": "3.0",
    "rule_template": "cs",
}


def get_settings():
    out = dict(DEFAULT_SETTINGS)
    with conn() as c:
        for r in c.execute("SELECT k, v FROM settings"):
            out[r["k"]] = r["v"]
    # 环境变量优先（便于容器部署时不把 key 写进库）
    if os.environ.get("EVALDESK_API_KEY"):
        out["llm_api_key"] = os.environ["EVALDESK_API_KEY"]
    if os.environ.get("EVALDESK_BASE_URL"):
        out["llm_base_url"] = os.environ["EVALDESK_BASE_URL"]
    if os.environ.get("EVALDESK_MODEL"):
        out["llm_model"] = os.environ["EVALDESK_MODEL"]
    return out


def set_settings(kv):
    def _w(c):
        for k, v in kv.items():
            if k in DEFAULT_SETTINGS:
                c.execute("INSERT INTO settings(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v",
                          (k, str(v)))
    write(_w)


def dumps(o):
    return json.dumps(o, ensure_ascii=False)


def loads(s, default=None):
    if not s:
        return default
    try:
        return json.loads(s)
    except Exception:
        return default
