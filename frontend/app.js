// Formulário de avaliação do atendimento — uma pergunta por ecrã.
// Sem dependências: a definição das perguntas vem de GET /api/form.

(() => {
  "use strict";

  const API = "/api";
  // Modo demo: se a página definir window.SGA_DEMO_FORM, funciona sem backend (nada é guardado).
  const DEMO_FORM = window.SGA_DEMO_FORM || null;
  const AUTO_ADVANCE_MS = 280;
  const STORAGE_KEY = "sga-form-progress";

  const $screen = document.getElementById("screen");
  const $nav = document.getElementById("nav");
  const $back = document.getElementById("back");
  const $next = document.getElementById("next");
  const $progress = document.getElementById("progress");

  const params = new URLSearchParams(location.search);
  const source = (params.get("local") || params.get("src") || "").slice(0, 64) || null;

  const state = {
    form: null,
    answers: {},
    idx: -1, // -1 = intro, >= 0 = pergunta visível n.º idx
    startedAt: null,
    sending: false,
    sessionId: null, // sessão no backend, para medir desistências
    timings: {},     // { idPergunta: ms com a pergunta no ecrã (página visível) }
    enteredAt: null, // quando a pergunta atual apareceu (ou a página voltou a ficar visível)
  };

  // ------------------------------------------------------------------ helpers
  const el = (tag, attrs = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === "class") node.className = v;
      else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? "" : v);
    }
    for (const c of children.flat()) {
      if (c == null) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  };

  const isEmpty = (v) =>
    v == null || v === "" || (Array.isArray(v) && !v.length) ||
    (typeof v === "object" && !Array.isArray(v) && !Object.keys(v).length);

  const isVisible = (q) => !q.showIf || q.showIf.in.includes(state.answers[q.showIf.question]);
  const visibleQuestions = () => state.form.questions.filter(isVisible);
  const current = () => visibleQuestions()[state.idx];

  const save = () => {
    if (state.idx === -2) return; // depois de enviar não guardamos nada
    try {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify({
        formId: state.form.id, version: state.form.version,
        answers: state.answers, idx: state.idx, startedAt: state.startedAt,
        sessionId: state.sessionId, timings: state.timings,
      }));
    } catch { /* modo privado, etc. */ }
  };

  const restore = () => {
    try {
      const s = JSON.parse(sessionStorage.getItem(STORAGE_KEY));
      if (s && s.formId === state.form.id && s.version === state.form.version) {
        Object.assign(state, {
          answers: s.answers || {}, idx: s.idx ?? -1, startedAt: s.startedAt,
          sessionId: s.sessionId || null, timings: s.timings || {},
        });
      }
    } catch { /* ignora */ }
  };

  const setAnswer = (q, v) => {
    if (isEmpty(v)) delete state.answers[q.id];
    else state.answers[q.id] = v;
    save();
    updateNav();
  };

  // ------------------------------------------------------------------ tempos e progresso
  // Soma ao tempo da pergunta atual o que passou desde enteredAt.
  function flushTiming() {
    const q = state.idx >= 0 ? current() : null;
    if (q && state.enteredAt) {
      state.timings[q.id] = (state.timings[q.id] || 0) + (Date.now() - state.enteredAt);
    }
    state.enteredAt = null;
  }

  function startTiming() {
    state.enteredAt = state.idx >= 0 && !document.hidden ? Date.now() : null;
  }

  // Diz ao backend em que pergunta a pessoa está (sem respostas!). Falhas são ignoradas.
  function syncProgress() {
    if (DEMO_FORM || !state.sessionId || state.idx === -2) return;
    const q = state.idx >= 0 ? current() : null;
    fetch(`${API}/sessions/${state.sessionId}/progress`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: q ? q.id : null, timings: state.timings }),
      keepalive: true, // continua a enviar mesmo se a página estiver a fechar
    }).catch(() => {});
  }

  async function openSession() {
    if (DEMO_FORM || state.sessionId) return;
    try {
      const res = await fetch(`${API}/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source }),
      });
      if (res.ok) {
        state.sessionId = (await res.json()).id;
        save();
      }
    } catch { /* sem sessão, o formulário funciona na mesma */ }
  }

  // Tempo com a página escondida (mudou de app, bloqueou o telemóvel) não conta.
  // É também a melhor altura para avisar o backend, porque a pessoa pode não voltar.
  document.addEventListener("visibilitychange", () => {
    if (!state.form) return;
    if (document.hidden) {
      flushTiming();
      save();
      syncProgress();
    } else {
      startTiming();
    }
  });

  // ------------------------------------------------------------------ navegação
  function go(idx) {
    flushTiming();
    $screen.classList.add("out");
    setTimeout(() => {
      state.idx = idx;
      save();
      render();
      startTiming();
      syncProgress();
      $screen.classList.remove("out");
      // reinicia a animação de entrada
      $screen.style.animation = "none"; void $screen.offsetWidth; $screen.style.animation = "";
      window.scrollTo({ top: 0 });
    }, 160);
  }

  function next() {
    if (state.idx === -1) {
      state.startedAt ??= Date.now();
      return go(0);
    }
    const q = current();
    if (q.required && isEmpty(state.answers[q.id])) return;
    if (state.idx >= visibleQuestions().length - 1) return submit();
    go(state.idx + 1);
  }

  function back() {
    if (state.idx >= 0) go(state.idx - 1);
  }

  function autoAdvance() {
    // Só avança sozinho se não for a última pergunta (o envio é sempre explícito).
    if (state.idx < visibleQuestions().length - 1) setTimeout(next, AUTO_ADVANCE_MS);
  }

  function updateNav() {
    const qs = visibleQuestions();
    const inQuestion = state.idx >= 0 && state.idx < qs.length;
    $nav.hidden = !inQuestion;
    $progress.style.width = state.idx < 0 ? "0%" : `${Math.min(100, (state.idx / qs.length) * 100)}%`;
    if (!inQuestion) return;

    const q = qs[state.idx];
    const empty = isEmpty(state.answers[q.id]);
    const last = state.idx === qs.length - 1;

    $back.style.visibility = state.idx > 0 ? "visible" : "hidden";
    $next.disabled = state.sending || (q.required && empty);
    $next.textContent = state.sending ? "A enviar…" : last ? "Enviar" : empty && !q.required ? "Saltar" : "Continuar";
  }

  $next.addEventListener("click", next);
  $back.addEventListener("click", back);

  document.addEventListener("keydown", (e) => {
    if (state.idx < -1 || !state.form) return;
    const inText = e.target.tagName === "TEXTAREA";
    if (e.key === "Enter" && (!inText || e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      if (!$next.disabled || state.idx === -1) next();
      return;
    }
    // Atalhos numéricos 1–9 para escolher opções
    if (!inText && /^[1-9]$/.test(e.key)) {
      const btns = $screen.querySelectorAll("[data-key]");
      btns[Number(e.key) - 1]?.click();
    }
  });

  // ------------------------------------------------------------------ ícones (SVG de linha, sem emojis)
  // Em questions.json usa-se "icon": "<nome>". Nomes desconhecidos são ignorados.
  const ICONS = {
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    cross: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
    half: '<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor"/>',
    building: '<path d="M4 21h16M6 21V4h12v17M9 8h1.5M13.5 8H15M9 12h1.5M13.5 12H15M10.5 21v-4h3v4"/>',
    laptop: '<rect x="4.5" y="5" width="15" height="10.5" rx="1"/><path d="M2.5 19h19"/>',
    mail: '<rect x="3" y="5.5" width="18" height="13" rx="1"/><path d="M3.5 6.5l8.5 6.5 8.5-6.5"/>',
    phone: '<rect x="7" y="2.5" width="10" height="19" rx="2"/><path d="M11 18h2"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    list: '<path d="M9 7h11M9 12h11M9 17h11M4.5 7h.01M4.5 12h.01M4.5 17h.01"/>',
    lock: '<rect x="5" y="10.5" width="14" height="10" rx="1"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5"/>',
  };
  const icon = (name, cls = "icon") => {
    if (!ICONS[name]) return null;
    const span = el("span", { class: cls, "aria-hidden": "true" });
    span.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"
      stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;
    return span;
  };

  // Carinha desenhada: a boca vai de triste (1) a sorridente (5).
  const face = (level, max) => {
    const t = max > 1 ? (level - 1) / (max - 1) : 0.5; // 0..1
    const curve = (t - 0.5) * 16;                       // -8 (triste) .. +8 (sorriso)
    // no nível máximo os olhos viram arcos sorridentes (^ ^)
    const eyes = t === 1
      ? `<path d="M15 22.5 Q18 18.5 21 22.5M27 22.5 Q30 18.5 33 22.5" stroke-width="2"/>`
      : `<circle cx="18" cy="21" r="1.7" fill="currentColor" stroke="none"/>
         <circle cx="30" cy="21" r="1.7" fill="currentColor" stroke="none"/>`;
    const span = el("span", { class: "face", "aria-hidden": "true" });
    span.innerHTML = `<svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">
      <circle cx="24" cy="24" r="20"/>
      ${eyes}
      <path d="M15.5 ${32 - curve / 2} Q24 ${32 + curve} 32.5 ${32 - curve / 2}"/>
    </svg>`;
    return span;
  };

  // Barrinha de "nível" (ex.: tempo de espera), à direita da opção.
  const meter = (n, max) => el("span", { class: "meter", "aria-hidden": "true" },
    Array.from({ length: max }, (_, i) => el("i", { class: i < n ? "on" : "" })));

  // ------------------------------------------------------------------ renderizadores por tipo
  const renderers = {
    single(q) {
      const value = state.answers[q.id];
      return el("div", { class: "options", role: "radiogroup" },
        q.options.map((o) => el("button", {
          type: "button", class: "opt", role: "radio", "data-key": true,
          "aria-checked": String(o.value === value),
          onclick: () => { setAnswer(q, o.value); render(); autoAdvance(); },
        },
        o.icon ? icon(o.icon, "opt__icon") : null,
        el("span", { class: "opt__label" }, o.label),
        o.meter ? meter(o.meter, q.meterMax || 4) : null)),
      );
    },

    yesno(q) {
      const node = renderers.single(q);
      node.classList.replace("options", "tiles");
      return node;
    },

    faces(q) {
      const value = state.answers[q.id];
      const n = q.options.length;
      return el("div", { class: "faces", role: "radiogroup" },
        q.options.map((o, i) => el("button", {
          type: "button", role: "radio", "data-key": true, title: o.label,
          "aria-checked": String(o.value === value),
          onclick: () => { setAnswer(q, o.value); render(); autoAdvance(); },
        }, face(i + 1, n), el("span", { class: "faces__label" }, o.label))),
      );
    },

    // compatibilidade com o nome antigo do tipo
    emoji(q) { return renderers.faces(q); },

    multi(q) {
      const value = state.answers[q.id] || [];
      const max = q.maxSelect || Infinity;
      const hint = el("div", { class: "hint" },
        Number.isFinite(max) ? `${value.length} de ${max} escolhidas` : "");
      return el("div", {},
        el("div", { class: q.layout === "list" || !Number.isFinite(max) ? "options" : "chips" },
          q.options.map((o) => {
            const on = value.includes(o.value);
            return el("button", {
              type: "button", class: "opt", "data-key": true, "aria-pressed": String(on),
              onclick: () => {
                let v = on ? value.filter((x) => x !== o.value) : [...value, o.value];
                if (v.length > max) v = v.slice(-max); // substitui a mais antiga
                setAnswer(q, v);
                render();
              },
            },
            o.icon ? icon(o.icon, "opt__icon") : null,
            el("span", { class: "opt__label" }, o.label),
            el("span", { class: "opt__check", "aria-hidden": "true" }));
          }),
        ),
        hint,
      );
    },

    stars(q) {
      const value = state.answers[q.id] || {};
      const max = q.max || 5;
      return el("div", { class: "stars-list" },
        q.items.map((item) => {
          const cur = value[item.value] || 0;
          return el("div", { class: "stars-row" },
            el("span", {}, item.label),
            el("div", { class: "stars", role: "radiogroup", "aria-label": item.label },
              Array.from({ length: max }, (_, i) => i + 1).map((n) => el("button", {
                type: "button", class: n <= cur ? "on" : "", role: "radio",
                "aria-label": `${n} de ${max}`, "aria-checked": String(n === cur),
                onclick: () => {
                  const v = { ...value };
                  if (cur === n) delete v[item.value]; // tocar outra vez limpa
                  else v[item.value] = n;
                  setAnswer(q, v);
                  render();
                },
              }, "★")),
            ),
          );
        }),
      );
    },

    scale(q) {
      const value = state.answers[q.id];
      const span = q.max - q.min;
      return el("div", {},
        el("div", { class: "scale", role: "radiogroup" },
          Array.from({ length: span + 1 }, (_, i) => q.min + i).map((n) => el("button", {
            type: "button", role: "radio", "aria-checked": String(n === value),
            style: `--c: hsl(${((n - q.min) / span) * 130} 65% 42%)`,
            onclick: () => { setAnswer(q, n); render(); autoAdvance(); },
          }, n)),
        ),
        el("div", { class: "scale-labels" }, el("span", {}, q.minLabel || ""), el("span", {}, q.maxLabel || "")),
      );
    },

    text(q) {
      const max = q.maxLength || 1000;
      const counter = el("div", { class: "counter" });
      const ta = el("textarea", { maxlength: max, placeholder: q.placeholder || "", "aria-label": q.title });
      ta.value = state.answers[q.id] || "";
      const upd = () => { counter.textContent = `${ta.value.length}/${max}`; };
      ta.addEventListener("input", () => { setAnswer(q, ta.value.trim() ? ta.value : ""); upd(); });
      upd();
      setTimeout(() => ta.focus({ preventScroll: true }), 350);
      return el("div", {}, ta, counter);
    },
  };

  // ------------------------------------------------------------------ ecrãs
  function renderIntro() {
    const f = state.form;
    const n = f.questions.filter((q) => !q.showIf).length;
    return el("div", { class: "hero" },
      el("p", { class: "kicker" }, "Inquérito de satisfação"),
      el("h1", {}, f.title),
      el("p", { class: "sub" }, f.intro),
      el("div", { class: "meta" },
        el("span", {}, icon("clock"), "Cerca de 1 minuto"),
        el("span", {}, icon("list"), `${n} perguntas`),
        el("span", {}, icon("lock"), "Anónimo")),
      el("button", { type: "button", class: "btn btn--primary btn--big", onclick: next },
        Object.keys(state.answers).length ? "Continuar" : "Começar"),
    );
  }

  // Pequenas frases de incentivo conforme o progresso.
  function stepNote(i, total) {
    if (i === total - 1) return "Última pergunta";
    if (i === total - 2) return "Quase a terminar";
    if (i === Math.floor(total / 2)) return "A meio caminho";
    return "";
  }

  function renderQuestion(q) {
    const qs = visibleQuestions();
    return el("div", {},
      el("p", { class: "step" }, `${state.idx + 1} de ${qs.length}`, el("span", { class: "step__note" }, stepNote(state.idx, qs.length))),
      el("h1", {}, q.title, !q.required ? el("span", { class: "optional" }, " (opcional)") : null),
      el("p", { class: "sub" }, q.subtitle || ""),
      (renderers[q.type] || (() => el("p", { class: "error" }, `Tipo desconhecido: ${q.type}`)))(q),
    );
  }

  function formatDuration(ms) {
    const s = Math.max(1, Math.round(ms / 1000));
    if (s < 60) return `${s} s`;
    const m = Math.floor(s / 60), r = s % 60;
    return r ? `${m} min ${r} s` : `${m} min`;
  }

  function renderThanks() {
    return el("div", { class: "hero" },
      (() => {
        const c = el("div", { class: "check", "aria-hidden": "true" });
        c.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
        return c;
      })(),
      el("h1", {}, state.form.thanks || "Obrigado."),
      state.lastDuration ? el("p", { class: "stat" },
        el("span", { class: "stat__num" }, formatDuration(state.lastDuration)),
        el("span", { class: "stat__label" }, "foi o tempo que demorou a responder")) : null,
      el("p", { class: "sub" }, DEMO_FORM ? "Modo demonstração: nada foi guardado." : "Já pode fechar esta página."),
      DEMO_FORM && state.lastPayload ? el("details", { class: "demo-payload" },
        el("summary", {}, "Ver o que seria guardado"),
        el("pre", {}, JSON.stringify(state.lastPayload, null, 2))) : null,
      DEMO_FORM ? el("button", {
        type: "button", class: "btn btn--primary btn--big",
        onclick: () => { Object.assign(state, { answers: {}, timings: {}, startedAt: null }); go(-1); },
      }, "Responder outra vez") : null,
    );
  }

  function render() {
    let node;
    if (state.idx === -1) node = renderIntro();
    else if (state.idx === -2) node = renderThanks();
    else node = renderQuestion(current());
    $screen.replaceChildren(node);
    updateNav();
    if (state.idx === -2) $progress.style.width = "100%";
  }

  // ------------------------------------------------------------------ envio
  async function submit() {
    if (state.sending) return;
    state.sending = true;
    updateNav();
    $screen.querySelector(".error")?.remove();

    // Só envia respostas de perguntas visíveis (ex.: limpa o "motivo" se depois disse "Sim").
    const answers = {};
    for (const q of visibleQuestions()) if (!isEmpty(state.answers[q.id])) answers[q.id] = state.answers[q.id];

    flushTiming();
    startTiming(); // se o envio falhar e a pessoa continuar, o tempo volta a contar
    const timings = {};
    for (const q of visibleQuestions()) if (state.timings[q.id]) timings[q.id] = state.timings[q.id];

    const duration = state.startedAt ? Date.now() - state.startedAt : null;
    const payload = {
      answers,
      timings,
      session_id: state.sessionId,
      source,
      duration_ms: duration,
      website: document.getElementById("website").value || null,
    };

    if (DEMO_FORM) {
      await new Promise((r) => setTimeout(r, 500));
      state.lastPayload = { answers, timings, source, duration_ms: duration };
      state.lastDuration = duration;
      sessionStorage.removeItem(STORAGE_KEY);
      state.sending = false;
      return go(-2);
    }

    try {
      const res = await fetch(`${API}/responses`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.detail || `Erro ${res.status}`);
      }
      sessionStorage.removeItem(STORAGE_KEY);
      state.sending = false;
      state.lastDuration = duration;
      go(-2);
    } catch (err) {
      state.sending = false;
      updateNav();
      $screen.append(el("p", { class: "error" },
        `Não foi possível enviar (${err.message}). Verifique a ligação e tente outra vez.`));
    }
  }

  // ------------------------------------------------------------------ arranque
  (async () => {
    try {
      if (DEMO_FORM) {
        state.form = structuredClone(DEMO_FORM);
        document.getElementById("topbar").append(el("span", { class: "demo-badge" }, "Demo"));
      } else {
        const res = await fetch(`${API}/form`);
        if (!res.ok) throw new Error(res.status);
        state.form = await res.json();
      }
      document.title = state.form.title;
      restore();
      if (state.idx >= visibleQuestions().length) state.idx = -1;
      render();
      startTiming();
      await openSession();
    } catch {
      $screen.replaceChildren(el("p", { class: "error" }, "Não foi possível carregar o formulário. Tente recarregar a página."));
    }
  })();
})();
