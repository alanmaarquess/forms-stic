"""
Backend do formulário de avaliação do atendimento (IEEE SB UA).

- GET  /api/form              -> definição do formulário (questions.json)
- POST /api/responses         -> submeter uma resposta
- GET  /api/responses         -> listar respostas (requer X-Admin-Token)  [painel]
- GET  /api/responses.csv     -> exportar CSV          (requer X-Admin-Token)
- POST /api/sessions          -> abrir sessão (uma por visita à página)
- POST /api/sessions/{id}/progress -> pergunta atual + tempos (sem respostas)
- GET  /api/sessions          -> listar sessões / desistências (requer X-Admin-Token)
- GET  /api/funnel            -> resumo: abriu / começou / terminou, por pergunta
- /                           -> frontend estático
"""

from __future__ import annotations

import csv
import io
import json
import os
import sqlite3
import statistics
import time
import uuid
from collections import defaultdict, deque
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

BASE_DIR = Path(__file__).resolve().parent
FRONTEND_DIR = BASE_DIR.parent / "frontend"
QUESTIONS_PATH = Path(os.getenv("QUESTIONS_PATH", BASE_DIR / "questions.json"))
DB_PATH = Path(os.getenv("DB_PATH", BASE_DIR / "data.db"))
ADMIN_TOKEN = os.getenv("ADMIN_TOKEN", "")  # vazio = endpoints de admin desativados
CORS_ORIGINS = [o for o in os.getenv("CORS_ORIGINS", "").split(",") if o]
RATE_LIMIT = int(os.getenv("RATE_LIMIT_PER_HOUR", "20"))
SESSION_RATE_LIMIT = int(os.getenv("SESSION_RATE_LIMIT_PER_HOUR", "60"))
# Sessão sem atividade há mais de X minutos e não enviada = desistência
ABANDON_AFTER_MIN = int(os.getenv("ABANDON_AFTER_MIN", "30"))
MAX_QUESTION_MS = 3600 * 1000  # tempos absurdos são cortados a 1h

app = FastAPI(title="Formulário Atendimento", docs_url="/api/docs", openapi_url="/api/openapi.json")

if CORS_ORIGINS:  # útil se o painel do Gabriel correr noutro domínio/porta
    app.add_middleware(
        CORSMiddleware,
        allow_origins=CORS_ORIGINS,
        allow_methods=["GET", "POST"],
        allow_headers=["Content-Type", "X-Admin-Token"],
    )


# --------------------------------------------------------------------------- #
# Base de dados
# --------------------------------------------------------------------------- #
@contextmanager
def db():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def init_db() -> None:
    with db() as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS responses (
                id           INTEGER PRIMARY KEY AUTOINCREMENT,
                form_id      TEXT    NOT NULL,
                form_version INTEGER NOT NULL,
                created_at   TEXT    NOT NULL,
                source       TEXT,
                duration_ms  INTEGER,
                answers      TEXT    NOT NULL
            )
            """
        )
        conn.execute("CREATE INDEX IF NOT EXISTS idx_responses_created ON responses(created_at)")
        # Migração: colunas novas em BDs já existentes
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(responses)")}
        if "session_id" not in cols:
            conn.execute("ALTER TABLE responses ADD COLUMN session_id TEXT")
        if "timings" not in cols:
            conn.execute("ALTER TABLE responses ADD COLUMN timings TEXT")

        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS sessions (
                id            TEXT PRIMARY KEY,
                form_id       TEXT    NOT NULL,
                form_version  INTEGER NOT NULL,
                source        TEXT,
                opened_at     TEXT    NOT NULL,  -- abriu a página
                started_at    TEXT,              -- carregou em "Começar"
                updated_at    TEXT    NOT NULL,  -- último sinal de vida
                last_question TEXT,              -- pergunta no ecrã no último sinal
                timings       TEXT    NOT NULL DEFAULT '{}',
                completed     INTEGER NOT NULL DEFAULT 0,
                response_id   INTEGER
            )
            """
        )
        conn.execute("CREATE INDEX IF NOT EXISTS idx_sessions_opened ON sessions(opened_at)")


init_db()


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def load_form() -> dict[str, Any]:
    # Lido a cada pedido para que alterações ao JSON entrem logo em vigor.
    with open(QUESTIONS_PATH, encoding="utf-8") as f:
        return json.load(f)


# --------------------------------------------------------------------------- #
# Validação das respostas contra a definição do formulário
# --------------------------------------------------------------------------- #
class ValidationFailed(Exception):
    pass


def is_visible(q: dict, answers: dict) -> bool:
    cond = q.get("showIf")
    if not cond:
        return True
    return answers.get(cond["question"]) in cond["in"]


def is_empty(v: Any) -> bool:
    return v is None or v == "" or v == [] or v == {}


def validate_answer(q: dict, v: Any) -> Any:
    t = q["type"]
    qid = q["id"]

    if t in ("single", "faces", "emoji", "yesno"):
        allowed = {o["value"] for o in q["options"]}
        if v not in allowed:
            raise ValidationFailed(f"'{qid}': opção inválida")
        return v

    if t == "multi":
        if not isinstance(v, list):
            raise ValidationFailed(f"'{qid}': esperada uma lista")
        allowed = {o["value"] for o in q["options"]}
        vals = list(dict.fromkeys(v))  # remove duplicados, mantém ordem
        if any(x not in allowed for x in vals):
            raise ValidationFailed(f"'{qid}': opção inválida")
        if "maxSelect" in q and len(vals) > q["maxSelect"]:
            raise ValidationFailed(f"'{qid}': máximo de {q['maxSelect']} opções")
        return vals

    if t == "stars":
        if not isinstance(v, dict):
            raise ValidationFailed(f"'{qid}': esperado um objeto")
        allowed = {i["value"] for i in q["items"]}
        mx = q.get("max", 5)
        out = {}
        for k, n in v.items():
            if k not in allowed or not isinstance(n, int) or isinstance(n, bool) or not 1 <= n <= mx:
                raise ValidationFailed(f"'{qid}': avaliação inválida em '{k}'")
            out[k] = n
        return out

    if t == "scale":
        if not isinstance(v, int) or isinstance(v, bool) or not q["min"] <= v <= q["max"]:
            raise ValidationFailed(f"'{qid}': valor fora da escala")
        return v

    if t == "text":
        if not isinstance(v, str):
            raise ValidationFailed(f"'{qid}': esperado texto")
        v = v.strip()
        if len(v) > q.get("maxLength", 1000):
            raise ValidationFailed(f"'{qid}': texto demasiado longo")
        return v

    raise ValidationFailed(f"'{qid}': tipo desconhecido '{t}'")


def validate(form: dict, raw: dict) -> dict:
    clean: dict[str, Any] = {}
    for q in form["questions"]:  # ordem importa para o showIf
        qid = q["id"]
        if not is_visible(q, clean):
            continue
        v = raw.get(qid)
        if is_empty(v):
            if q.get("required"):
                raise ValidationFailed(f"'{qid}' é obrigatória")
            continue
        v = validate_answer(q, v)
        if not is_empty(v):
            clean[qid] = v
    return clean


# --------------------------------------------------------------------------- #
# Rate limit simples em memória (anti-spam básico)
# --------------------------------------------------------------------------- #
_hits: dict[tuple[str, str], deque] = defaultdict(deque)


def check_rate_limit(ip: str, bucket: str = "responses", limit: int | None = None) -> None:
    limit = RATE_LIMIT if limit is None else limit
    now = time.time()
    q = _hits[(bucket, ip)]
    while q and now - q[0] > 3600:
        q.popleft()
    if len(q) >= limit:
        raise HTTPException(429, "Demasiados pedidos. Tente mais tarde.")
    q.append(now)


def clean_timings(form: dict, raw: dict[str, Any] | None) -> dict[str, int]:
    """Tempo (ms) passado em cada pergunta. Ignora ids desconhecidos e valores inválidos."""
    ids = {q["id"] for q in form["questions"]}
    out = {}
    for k, v in (raw or {}).items():
        if k in ids and isinstance(v, (int, float)) and not isinstance(v, bool) and v >= 0:
            out[k] = min(int(v), MAX_QUESTION_MS)
    return out


def require_admin(token: str | None) -> None:
    if not ADMIN_TOKEN or token != ADMIN_TOKEN:
        raise HTTPException(401, "Não autorizado")


# --------------------------------------------------------------------------- #
# Rotas
# --------------------------------------------------------------------------- #
class Submission(BaseModel):
    answers: dict[str, Any]
    source: str | None = Field(default=None, max_length=64)  # ex.: ?local=balcao-1 no QR
    duration_ms: int | None = Field(default=None, ge=0, le=24 * 3600 * 1000)
    website: str | None = None  # honeypot: humanos não preenchem
    session_id: str | None = Field(default=None, max_length=64)
    timings: dict[str, Any] | None = None  # {pergunta: ms}


class NewSession(BaseModel):
    source: str | None = Field(default=None, max_length=64)


class Progress(BaseModel):
    question: str | None = Field(default=None, max_length=64)  # None = ainda no ecrã inicial
    timings: dict[str, Any] | None = None


@app.get("/api/form")
def get_form():
    return load_form()


@app.post("/api/responses", status_code=201)
def submit(sub: Submission, request: Request):
    if sub.website:  # bot: fingimos sucesso
        return {"ok": True}
    check_rate_limit(request.client.host if request.client else "unknown")

    form = load_form()
    try:
        answers = validate(form, sub.answers)
    except ValidationFailed as e:
        raise HTTPException(422, str(e))

    timings = clean_timings(form, sub.timings)
    ts = now_iso()
    with db() as conn:
        cur = conn.execute(
            "INSERT INTO responses"
            " (form_id, form_version, created_at, source, duration_ms, answers, session_id, timings)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                form["id"],
                form.get("version", 1),
                ts,
                sub.source,
                sub.duration_ms,
                json.dumps(answers, ensure_ascii=False),
                sub.session_id,
                json.dumps(timings),
            ),
        )
        if sub.session_id:
            conn.execute(
                "UPDATE sessions SET completed = 1, response_id = ?, updated_at = ?, timings = ?,"
                " last_question = NULL, started_at = COALESCE(started_at, ?)"
                " WHERE id = ? AND completed = 0",
                (cur.lastrowid, ts, json.dumps(timings), ts, sub.session_id),
            )
    return {"ok": True, "id": cur.lastrowid}


# ----------------------------- sessões (tempos e desistências) ------------- #
@app.post("/api/sessions", status_code=201)
def open_session(body: NewSession, request: Request):
    check_rate_limit(request.client.host if request.client else "unknown", "sessions", SESSION_RATE_LIMIT)
    form = load_form()
    sid = uuid.uuid4().hex
    ts = now_iso()
    with db() as conn:
        conn.execute(
            "INSERT INTO sessions (id, form_id, form_version, source, opened_at, updated_at)"
            " VALUES (?, ?, ?, ?, ?, ?)",
            (sid, form["id"], form.get("version", 1), body.source, ts, ts),
        )
    return {"id": sid}


@app.post("/api/sessions/{sid}/progress", status_code=204)
def session_progress(sid: str, body: Progress):
    form = load_form()
    ids = {q["id"] for q in form["questions"]}
    if body.question is not None and body.question not in ids:
        raise HTTPException(422, "Pergunta desconhecida")
    ts = now_iso()
    with db() as conn:
        row = conn.execute("SELECT completed, opened_at FROM sessions WHERE id = ?", (sid,)).fetchone()
        if row is None:
            raise HTTPException(404, "Sessão não encontrada")
        # Sessões fechadas ou muito antigas já não mudam
        too_old = row["opened_at"] < (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()
        if row["completed"] or too_old:
            return Response(status_code=204)
        conn.execute(
            "UPDATE sessions SET last_question = ?, timings = ?, updated_at = ?,"
            " started_at = CASE WHEN ? IS NOT NULL THEN COALESCE(started_at, ?) ELSE started_at END"
            " WHERE id = ?",
            (body.question, json.dumps(clean_timings(form, body.timings)), ts, body.question, ts, sid),
        )
    return Response(status_code=204)


def fetch_rows(since: str | None, until: str | None) -> list[dict]:
    sql, args = "SELECT * FROM responses WHERE 1=1", []
    if since:
        sql += " AND created_at >= ?"
        args.append(since)
    if until:
        sql += " AND created_at < ?"
        args.append(until)
    sql += " ORDER BY created_at DESC"
    with db() as conn:
        rows = conn.execute(sql, args).fetchall()
    return [
        {**dict(r), "answers": json.loads(r["answers"]), "timings": json.loads(r["timings"] or "{}")}
        for r in rows
    ]


@app.get("/api/responses")
def list_responses(
    since: str | None = None,
    until: str | None = None,
    x_admin_token: str | None = Header(default=None),
):
    require_admin(x_admin_token)
    rows = fetch_rows(since, until)
    return {"count": len(rows), "responses": rows}


@app.get("/api/responses.csv")
def export_csv(
    since: str | None = None,
    until: str | None = None,
    x_admin_token: str | None = Header(default=None),
):
    require_admin(x_admin_token)
    form = load_form()
    rows = fetch_rows(since, until)

    # Uma coluna por pergunta; 'stars' expande para uma coluna por item.
    cols: list[tuple[str, str, str | None]] = []
    for q in form["questions"]:
        if q["type"] == "stars":
            cols += [(f"{q['id']}.{i['value']}", q["id"], i["value"]) for i in q["items"]]
        else:
            cols.append((q["id"], q["id"], None))

    buf = io.StringIO()
    w = csv.writer(buf)
    qids = [q["id"] for q in form["questions"]]
    w.writerow(["id", "created_at", "source", "duration_ms", *[c[0] for c in cols], *[f"tempo_ms.{q}" for q in qids]])
    for r in rows:
        a = r["answers"]
        vals = []
        for _, qid, sub in cols:
            v = a.get(qid)
            if sub is not None:
                v = (v or {}).get(sub)
            elif isinstance(v, list):
                v = ";".join(map(str, v))
            vals.append("" if v is None else v)
        t = r["timings"]
        w.writerow([r["id"], r["created_at"], r["source"] or "", r["duration_ms"] or "", *vals,
                    *[t.get(q, "") for q in qids]])

    return Response(
        "﻿" + buf.getvalue(),  # BOM para o Excel abrir acentos bem
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="respostas.csv"'},
    )


def fetch_sessions(since: str | None, until: str | None) -> list[dict]:
    sql, args = "SELECT * FROM sessions WHERE 1=1", []
    if since:
        sql += " AND opened_at >= ?"
        args.append(since)
    if until:
        sql += " AND opened_at < ?"
        args.append(until)
    sql += " ORDER BY opened_at DESC"
    cutoff = (datetime.now(timezone.utc) - timedelta(minutes=ABANDON_AFTER_MIN)).isoformat()
    with db() as conn:
        rows = conn.execute(sql, args).fetchall()
    out = []
    for r in rows:
        d = {**dict(r), "completed": bool(r["completed"]), "timings": json.loads(r["timings"] or "{}")}
        if d["completed"]:
            d["status"] = "completed"
        elif r["updated_at"] >= cutoff:
            d["status"] = "in_progress"
        elif r["started_at"] is None:
            d["status"] = "abandoned_intro"  # abriu mas nem carregou em "Começar"
        else:
            d["status"] = "abandoned"  # desistiu em last_question
        out.append(d)
    return out


@app.get("/api/sessions")
def list_sessions(
    since: str | None = None,
    until: str | None = None,
    x_admin_token: str | None = Header(default=None),
):
    require_admin(x_admin_token)
    rows = fetch_sessions(since, until)
    return {"count": len(rows), "sessions": rows}


@app.get("/api/funnel")
def funnel(
    since: str | None = None,
    until: str | None = None,
    x_admin_token: str | None = Header(default=None),
):
    """Resumo pronto para o painel: quantos abriram / começaram / terminaram,
    e por pergunta: quantos lá chegaram, quantos desistiram ali e o tempo mediano."""
    require_admin(x_admin_token)
    form = load_form()
    sessions = fetch_sessions(since, until)

    questions = []
    for q in form["questions"]:
        qid = q["id"]
        times = [s["timings"][qid] for s in sessions if qid in s["timings"]]
        reached = sum(1 for s in sessions if qid in s["timings"] or s["last_question"] == qid)
        questions.append({
            "id": qid,
            "title": q["title"],
            "reached": reached,
            "abandoned_here": sum(1 for s in sessions if s["status"] == "abandoned" and s["last_question"] == qid),
            "median_ms": int(statistics.median(times)) if times else None,
        })

    status_count = {k: sum(1 for s in sessions if s["status"] == k)
                    for k in ("completed", "in_progress", "abandoned", "abandoned_intro")}
    return {
        "opened": len(sessions),
        "started": sum(1 for s in sessions if s["started_at"]),
        "completed": sum(1 for s in sessions if s["completed"]),
        "status": status_count,
        "abandon_after_min": ABANDON_AFTER_MIN,
        "questions": questions,
    }


@app.get("/api/health")
def health():
    return {"ok": True}


# Frontend (tem de ser montado por último para não tapar /api)
app.mount("/", StaticFiles(directory=FRONTEND_DIR, html=True), name="frontend")
