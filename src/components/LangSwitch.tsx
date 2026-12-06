import { LANGS, lang, setLang } from "../i18n";

/** 中文 / 日本語 / English: each label in its own language, so anyone can find theirs. */
export function LangSwitch({ compact }: { compact?: boolean }) {
  return (
    <div className={`seg lang-switch ${compact ? "compact" : ""}`} role="radiogroup" aria-label="Language">
      {LANGS.map((l) => (
        <button key={l.key} role="radio" aria-checked={lang() === l.key} className={lang() === l.key ? "on" : ""} onClick={() => setLang(l.key)}>
          {l.label}
        </button>
      ))}
    </div>
  );
}
