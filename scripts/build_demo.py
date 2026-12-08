"""Gera dist/demo.html: o formulário num só ficheiro, sem backend (para demonstrações).

Uso: python3 scripts/build_demo.py
"""
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FE = ROOT / "frontend"

html = (FE / "index.html").read_text(encoding="utf-8")
css = (FE / "style.css").read_text(encoding="utf-8")
js = (FE / "app.js").read_text(encoding="utf-8")
form = json.loads((ROOT / "backend" / "questions.json").read_text(encoding="utf-8"))
# "</" escapado para o JSON não poder fechar a tag <script>
form_js = json.dumps(form, ensure_ascii=False).replace("</", "<\\/")

html = html.replace('<link rel="stylesheet" href="style.css" />', f"<style>\n{css}\n</style>")
html = html.replace(
    '<script src="app.js"></script>',
    f"<script>window.SGA_DEMO_FORM = {form_js};</script>\n  <script>\n{js}\n  </script>",
)
assert "SGA_DEMO_FORM" in html and "<style>" in html, "index.html mudou: atualizar build_demo.py"

out = ROOT / "dist" / "demo.html"
out.parent.mkdir(exist_ok=True)
out.write_text(html, encoding="utf-8")
print(f"OK -> {out}")
