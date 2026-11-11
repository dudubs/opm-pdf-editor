// Voice dictation for the text dialog, on the browser's Web Speech API (SpeechRecognition).
// The recognizer is the engine's own (Chromium/WebView2: server-side, needs a network); nothing is bundled.

interface RecognitionResult {
  isFinal: boolean;
  0: { transcript: string };
}
interface RecognitionEvent {
  resultIndex: number;
  results: ArrayLike<RecognitionResult>;
}
interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onresult: ((e: RecognitionEvent) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

const Ctor: (new () => Recognition) | undefined =
  (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;

export const dictationSupported = !!Ctor;

const LANG_KEY = "opmSpeechLang";
const LANGS = [
  ["he-IL", "עברית"],
  ["en-US", "English"],
] as const;

function savedLang(): string {
  try {
    const v = localStorage.getItem(LANG_KEY);
    if (v && LANGS.some(([code]) => code === v)) return v;
  } catch {}
  return "he-IL";
}

const ERRORS: Record<string, string> = {
  "not-allowed": "Microphone is blocked.",
  "service-not-allowed": "Speech recognition is blocked.",
  "audio-capture": "No microphone found.",
  network: "Speech recognition needs an internet connection.",
  "language-not-supported": "This language is not supported here.",
};

/**
 * Adds a mic button (and a language picker) to `bar`, dictating into `textarea`. Final results are inserted at
 * the caret; `onChange` is called after each insert so the live preview updates. Returns a function that stops
 * listening (call it when the dialog closes). Does nothing when the engine has no SpeechRecognition.
 */
export function attachDictation(
  textarea: HTMLTextAreaElement,
  bar: HTMLElement,
  status: HTMLElement,
  onChange: () => void,
): () => void {
  if (!Ctor) return () => {};

  const lang = document.createElement("select");
  lang.dataset.act = "voice-lang";
  lang.title = "Voice language";
  for (const [code, label] of LANGS) lang.add(new Option(label, code));
  lang.value = savedLang();
  lang.addEventListener("change", () => {
    try {
      localStorage.setItem(LANG_KEY, lang.value);
    } catch {}
    if (rec) rec.stop();
  });

  const mic = document.createElement("button");
  mic.type = "button";
  mic.dataset.act = "voice";
  mic.title = "Dictate";
  mic.textContent = "🎤";
  mic.setAttribute("aria-pressed", "false");

  const undo = document.createElement("button");
  undo.type = "button";
  undo.dataset.act = "voice-undo";
  undo.title = "Undo last voice insert";
  undo.textContent = "↶";
  undo.disabled = true;

  bar.prepend(mic, undo, lang);

  let rec: Recognition | null = null;
  /** What each voice insert added (separator included), oldest first. */
  const inserted: string[] = [];

  const insert = (text: string) => {
    const t = text.trim();
    if (!t) return;
    const at = textarea.selectionEnd ?? textarea.value.length;
    const before = textarea.value.slice(0, at);
    const add = (before && !/\s$/.test(before) ? " " : "") + t;
    textarea.setRangeText(add, at, at, "end");
    inserted.push(add);
    undo.disabled = false;
    onChange();
  };

  // Removes the most recent voice insert. The text may have been edited since: look for it from the end, and
  // skip (forget) inserts that are no longer there.
  undo.addEventListener("click", () => {
    while (inserted.length) {
      const add = inserted.pop()!;
      const i = textarea.value.lastIndexOf(add);
      if (i < 0) continue;
      textarea.setRangeText("", i, i + add.length, "end");
      onChange();
      break;
    }
    undo.disabled = inserted.length === 0;
    textarea.focus();
  });

  const stop = () => rec?.stop();

  mic.addEventListener("click", () => {
    if (rec) return stop();
    const r = new Ctor!();
    rec = r;
    r.lang = lang.value;
    r.continuous = true;
    r.interimResults = true;
    r.onstart = () => {
      mic.setAttribute("aria-pressed", "true");
      status.textContent = "Listening…";
    };
    r.onresult = (e) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        if (!res) continue;
        if (res.isFinal) insert(res[0].transcript);
        else interim += res[0].transcript;
      }
      status.textContent = interim ? `… ${interim}` : "Listening…";
    };
    r.onerror = (e) => {
      if (e.error === "aborted" || e.error === "no-speech") return;
      status.textContent = ERRORS[e.error] ?? `Voice error: ${e.error}`;
    };
    r.onend = () => {
      if (rec === r) rec = null;
      mic.setAttribute("aria-pressed", "false");
      if (status.textContent === "Listening…" || status.textContent?.startsWith("…")) status.textContent = "";
    };
    try {
      r.start();
    } catch {
      rec = null;
    }
    textarea.focus();
  });

  return () => {
    const r = rec;
    rec = null;
    r?.abort();
  };
}
