export const OWNER_PAGE_CSS = `
  :root {
    color-scheme: light dark;
    --background: #eff3f7;
    --panel: #ffffff;
    --text: #162637;
    --muted: #455a6d;
    --border: #728699;
    --surface: #e9f0f7;
    --primary: #164d83;
    --on-primary: #ffffff;
    --focus: #1b5ea3;
    --notice: #e5effa;
    --danger: #8b2e2d;
  }

  @media (prefers-color-scheme: dark) {
    :root {
      --background: #121b25;
      --panel: #192735;
      --text: #f0f5fb;
      --muted: #b6c6d5;
      --border: #8297ac;
      --surface: #223449;
      --primary: #a7d0ff;
      --on-primary: #11263a;
      --focus: #a7d0ff;
      --notice: #253d56;
      --danger: #ffb4a8;
    }
  }

  *, *::before, *::after { box-sizing: border-box; }

  body {
    margin: 0;
    padding: clamp(1rem, 6vw, 4rem) 1rem;
    background: var(--background);
    color: var(--text);
    font: 1rem/1.5 system-ui, sans-serif;
  }

  main {
    max-width: 30rem;
    margin-inline: auto;
    padding: clamp(1.125rem, 5vw, 2rem);
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 1rem;
    overflow-wrap: anywhere;
  }

  h1 { margin: 0 0 .75rem; font-size: 1.6rem; line-height: 1.2; }
  p { margin: 0 0 1rem; }
  .service { margin-bottom: .5rem; color: var(--muted); font-size: .875rem; font-weight: 650; }
  .hint { margin: 1rem 0 0; color: var(--muted); font-size: .875rem; }
  .notice { padding: .75rem; border-radius: .5rem; background: var(--notice); }
  .error { color: var(--danger); }

  form, label { display: grid; gap: .5rem; }
  form { gap: 1rem; }
  label { font-weight: 600; }

  input:not([type="hidden"]), button {
    min-height: 2.75rem;
    min-width: 0;
    border: 1px solid var(--border);
    border-radius: .5rem;
    padding: .625rem .875rem;
    font: inherit;
  }

  input:not([type="hidden"]) {
    width: 100%;
    background: var(--panel);
    color: var(--text);
  }

  button {
    background: var(--primary);
    border-color: var(--primary);
    color: var(--on-primary);
    font-weight: 650;
    cursor: pointer;
  }

  button.secondary, button.danger {
    background: var(--panel);
    border-color: var(--border);
    color: var(--text);
  }

  button.danger { color: var(--danger); }
  .actions { display: flex; flex-wrap: wrap; gap: .75rem; }
  .actions button { flex: 1 0 8rem; }

  :focus-visible { outline: 3px solid var(--focus); outline-offset: 3px; }

  ul { margin: 0 0 1rem; padding-inline-start: 1.375rem; }
  li + li { margin-top: .25rem; }
  code { padding: .125rem .375rem; border-radius: .25rem; background: var(--surface); }

  dl {
    display: grid;
    gap: .25rem .75rem;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 10rem), 1fr));
    margin: 0 0 1rem;
  }

  dt { font-weight: 600; }
  dd { margin: 0; color: var(--muted); font-variant-numeric: tabular-nums; }
`;
