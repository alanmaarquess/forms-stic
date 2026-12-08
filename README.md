# Formulário de Avaliação do Atendimento — IEEE SB UA

Formulário mobile-first (aberto via QR code), uma pergunta por ecrã, com tipos de resposta variados.

```
backend/
  app.py            API FastAPI + serve o frontend
  questions.json    definição do formulário (editar aqui as perguntas)
  data.db           SQLite (criado automaticamente, não vai para o git)
frontend/
  index.html, style.css, app.js   (sem build, sem dependências)
```

## Correr localmente

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
ADMIN_TOKEN=muda-isto .venv/bin/uvicorn backend.app:app --reload --port 8000
```

- Formulário: http://localhost:8000
- Docs da API (Swagger): http://localhost:8000/api/docs

### Variáveis de ambiente

| Variável              | Default                  | Para quê                                              |
|-----------------------|--------------------------|-------------------------------------------------------|
| `ADMIN_TOKEN`         | *(vazio = admin off)*    | Token para ler respostas (`X-Admin-Token`)            |
| `DB_PATH`             | `backend/data.db`        | Ficheiro SQLite                                       |
| `QUESTIONS_PATH`      | `backend/questions.json` | Definição do formulário                               |
| `CORS_ORIGINS`        | *(vazio)*                | Origens permitidas, separadas por vírgula (ex. painel)|
| `RATE_LIMIT_PER_HOUR` | `20`                     | Submissões máximas por IP/hora                        |
| `SESSION_RATE_LIMIT_PER_HOUR` | `60`             | Sessões novas por IP/hora                             |
| `ABANDON_AFTER_MIN`   | `30`                     | Minutos sem atividade até uma sessão contar como desistência |

## Demo sem backend (para mostrar)

```bash
python3 scripts/build_demo.py   # -> dist/demo.html
```
Gera um único ficheiro HTML com tudo lá dentro: abre com duplo clique, sem servidor.
Nada é guardado; no fim mostra o JSON que seria enviado. Volta a correr depois de mudar perguntas.

## Visual

Segue a identidade de www.ua.pt: barra preta, fundo branco, Roboto, cantos retos, botões pretos e
verde-lima `#92D400` só como destaque. Cores em variáveis no topo de `frontend/style.css`.

**Logótipo:** não está incluído. Pedir o SVG oficial aos STIC / Comunicação e guardar como
`frontend/logo.svg`. Aparece sozinho na barra de topo; sem ele mostra só o texto "universidade de aveiro".

## QR codes por local

Cada QR pode apontar para um URL com `?local=...`, por ex. `https://.../?local=balcao-academicos`.
Esse valor é guardado no campo `source` de cada resposta, para o painel poder filtrar por balcão.

## Tipos de pergunta (`questions.json`) — para a Inês

| `type`   | Aparência                         | Valor guardado                      |
|----------|-----------------------------------|-------------------------------------|
| `single` | lista de botões (com ícone opcional) | `"valor"`                        |
| `yesno`  | 2–3 mosaicos grandes              | `"valor"`                           |
| `faces`  | fila de carinhas desenhadas (triste → feliz) | `1..5` (o `value` de cada opção) |
| `multi`  | chips / checkboxes, `maxSelect` opcional | `["a", "b"]`                 |
| `stars`  | várias linhas com ⭐ (1 por `item`) | `{"simpatia": 4, "rapidez": 2}`   |
| `scale`  | escala numérica `min`..`max` (ex. 0–10) | `8`                           |
| `text`   | caixa de texto, `maxLength`       | `"texto"`                           |

Campos comuns: `id` (único, não mudar depois de haver respostas), `title`, `subtitle`, `required`.

Extras nas opções (sem emojis, para manter o tom institucional):
- `"icon"`: ícone de linha em SVG. Disponíveis: `check`, `cross`, `half`, `building`, `laptop`,
  `mail`, `phone`, `clock`, `list`, `lock` (definidos em `ICONS` no `frontend/app.js`).
- `"meter": n` + `"meterMax"` na pergunta: barrinha de nível à direita (ex.: tempo de espera).
- Em `multi`, com `maxSelect` as opções aparecem como chips; sem limite, como lista com caixas.
Perguntas condicionais: `"showIf": { "question": "resolvido", "in": ["nao", "parcial"] }`.

Alterações ao JSON entram logo em vigor (não é preciso reiniciar). Se mudares o significado
das perguntas, **incrementa `version`**: fica guardada em cada resposta.

## API — para o Gabriel (painel)

Todos os endpoints de leitura exigem o header `X-Admin-Token: <ADMIN_TOKEN>`.

### `GET /api/form`
Definição completa do formulário (o mesmo `questions.json`). Usa-a para obter os labels
das opções e não teres de os duplicar no painel.

### `GET /api/responses?since=2026-12-01&until=2027-01-01`
```json
{
  "count": 1,
  "responses": [
    {
      "id": 1,
      "form_id": "atendimento-reitoria",
      "form_version": 1,
      "created_at": "2026-12-02T14:17:16+00:00",
      "source": "balcao-2",
      "duration_ms": 7687,
      "session_id": "532700ad31e342298b3add7d480af969",
      "timings": { "servico": 1349, "perfil": 1094, "satisfacao": 655, "...": 0 },
      "answers": {
        "servico": "bolsas",
        "satisfacao": 4,
        "espera": "5-15",
        "resolvido": "nao",
        "motivo_nao_resolvido": ["documentos"],
        "aspetos": { "simpatia": 4, "rapidez": 2 },
        "destaques": ["simpatia", "rapidez"],
        "canal_preferido": "online",
        "recomendaria": 9,
        "comentario": "Podiam ter senhas online"
      }
    }
  ]
}
```
Perguntas opcionais não respondidas simplesmente não aparecem em `answers`.
`since`/`until` são comparados com `created_at` (UTC, ISO 8601).

**Tempos:**
- `duration_ms`: tempo total, do clique em "Começar" até "Enviar" (inclui pausas).
- `timings`: ms que cada pergunta esteve no ecrã. Se a pessoa voltar atrás, soma. O tempo com
  a página escondida (mudou de app, bloqueou o ecrã) **não** conta. Perguntas saltadas
  rapidamente também aparecem; perguntas nunca vistas não.

### `GET /api/funnel`  ← provavelmente o mais útil para o painel
Resumo já calculado de quem abriu, começou e terminou, e onde desistem:
```json
{
  "opened": 3, "started": 2, "completed": 1,
  "status": { "completed": 1, "in_progress": 0, "abandoned": 1, "abandoned_intro": 1 },
  "abandon_after_min": 30,
  "questions": [
    { "id": "espera", "title": "Quanto tempo esperou…", "reached": 2, "abandoned_here": 1, "median_ms": 1094 }
  ]
}
```

### `GET /api/sessions`
Uma linha por visita à página (com o mesmo `since`/`until`, aplicado a `opened_at`). `status`:
- `completed`: enviou (`response_id` liga à resposta)
- `in_progress`: atividade há menos de `ABANDON_AFTER_MIN` minutos
- `abandoned`: começou e desistiu; `last_question` diz onde
- `abandoned_intro`: abriu a página mas nem carregou em "Começar"

As sessões **não guardam respostas**, só em que pergunta a pessoa estava e os tempos.

### `GET /api/responses.csv`
Mesmo conteúdo em CSV (abre bem no Excel). `stars` vira uma coluna por item
(`aspetos.simpatia`, …), `multi` fica separado por `;` e há uma coluna `tempo_ms.<pergunta>` por pergunta.

### `POST /api/responses`
Usado pelo formulário. Body: `{ "answers": {...}, "timings": {...}, "session_id": "...", "source": "balcao-2", "duration_ms": 42000 }`.
O backend valida tudo contra o `questions.json` (opções válidas, obrigatórias, `showIf`,
`maxSelect`, limites) e devolve `422` com a mensagem se algo estiver errado.

## Anti-spam

Rate limit por IP (em memória) + campo honeypot escondido. Chega para um QR code numa parede;
se for preciso mais, pode-se acrescentar um token de sessão ou um captcha leve.
