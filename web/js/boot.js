// Runs before the page is drawn, so it doesn't flash in the wrong theme first.
// A separate file, because the server only lets scripts from files run.
{
  const root = document.documentElement;
  const saved = (key) => {
    try { return JSON.parse(localStorage.getItem("bvc." + key)); } catch { return null; }
  };
  let theme = null;
  try { theme = localStorage.theme; } catch { /* storage is blocked: use the defaults */ }
  root.dataset.theme = theme ?? (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
  root.dataset.accent = saved("accent") ?? "";
  root.dataset.size = saved("textSize") ?? "";
  root.dataset.motion = saved("reduceMotion") ? "reduce" : "";
  root.dataset.effects = saved("reduceEffects") ? "reduced" : "";
}
