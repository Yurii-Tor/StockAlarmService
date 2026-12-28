const FORM_STATE_KEY = 'stockalarm-pwa-update-form-v1';
let restoreGeneration = 0;

interface SavedFormState {
  userId: string;
  location: string;
  fields: Array<{ path: string; value: string; checked: boolean | null }>;
}

function selectorPath(element: Element): string {
  const parts: string[] = [];
  let current: Element | null = element;
  while (current && current !== document.body && current.parentElement) {
    if (current.id) {
      parts.unshift(`#${CSS.escape(current.id)}`);
      break;
    }
    const siblings = Array.from(current.parentElement.children).filter((entry) => entry.tagName === current!.tagName);
    const position = siblings.indexOf(current) + 1;
    parts.unshift(`${current.tagName.toLowerCase()}:nth-of-type(${position})`);
    current = current.parentElement;
  }
  return parts.join('>');
}

export function saveFormStateForUpdate(userId: string): void {
  const fields = Array.from(document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
    'input, textarea, select',
  )).filter((field) => !['password', 'hidden', 'file', 'submit', 'button', 'reset'].includes(field.type));
  const values: SavedFormState = {
    userId,
    location: window.location.pathname + window.location.search + window.location.hash,
    fields: fields.map((field) => ({
      path: selectorPath(field),
      value: field.value,
      checked: field instanceof HTMLInputElement ? field.checked : null,
    })),
  };
  try { sessionStorage.setItem(FORM_STATE_KEY, JSON.stringify(values)); } catch { /* storage may be unavailable */ }
}

export function restoreFormStateAfterUpdate(userId: string): void {
  const generation = ++restoreGeneration;
  let snapshot: SavedFormState;
  try {
    const serialized = sessionStorage.getItem(FORM_STATE_KEY);
    if (!serialized) return;
    const parsed = JSON.parse(serialized) as SavedFormState;
    if (!Array.isArray(parsed.fields)) {
      sessionStorage.removeItem(FORM_STATE_KEY);
      return;
    }
    if (parsed.userId !== userId || parsed.location !== window.location.pathname + window.location.search + window.location.hash) {
      sessionStorage.removeItem(FORM_STATE_KEY);
      return;
    }
    snapshot = parsed;
  } catch {
    try { sessionStorage.removeItem(FORM_STATE_KEY); } catch { /* storage may be unavailable */ }
    return;
  }

  const restore = (startedAt: number) => {
    if (generation !== restoreGeneration) return;
    if (snapshot.location !== window.location.pathname + window.location.search + window.location.hash) {
      try { sessionStorage.removeItem(FORM_STATE_KEY); } catch { /* storage may be unavailable */ }
      return;
    }
    const fields = snapshot.fields.flatMap((value) => {
      const field = document.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(value.path);
      return field ? [{ field, value }] : [];
    });
    if (fields.length < snapshot.fields.length && Date.now() - startedAt < 5_000) {
      window.setTimeout(() => restore(startedAt), 50);
      return;
    }
    try { sessionStorage.removeItem(FORM_STATE_KEY); } catch { /* storage may be unavailable */ }

    for (const { field, value } of fields) {
      if (field instanceof HTMLInputElement && typeof value.checked === 'boolean') {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked')?.set;
        setter?.call(field, value.checked);
      }
      const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
        : field instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(field, value.value);
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new Event('change', { bubbles: true }));
    }
  };
  requestAnimationFrame(() => requestAnimationFrame(() => restore(Date.now())));
}
