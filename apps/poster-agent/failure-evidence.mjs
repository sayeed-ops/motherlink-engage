// Evidence of a failed posting job, taken while the page is still open.
// Saved by store.saveFailureEvidence (agent-core.mjs); read with tools/job-evidence.mjs.

/** What the page looked like when a posting job broke: a screenshot, where it
 *  was, and the text of any dialog in front of it. Read-only and never allowed
 *  to throw — it rides on an error that is already on its way out. */
export async function captureFailureEvidence(page) {
  if (!page) return null;
  const out = {};
  try {
    Object.assign(
      out,
      await withTimeoutMs(
        page.evaluate(() => {
          const found = [];
          const walk = (root) => {
            root.querySelectorAll('[role="dialog"], [role="alertdialog"], faceplate-dialog, faceplate-modal, dialog[open]').forEach((el) => {
              const r = el.getBoundingClientRect();
              const text = (el.innerText || el.shadowRoot?.textContent || '').replace(/\s+/g, ' ').trim();
              if (r.width > 0 && r.height > 0 && text) found.push(text.slice(0, 300));
            });
            root.querySelectorAll('*').forEach((el) => el.shadowRoot && walk(el.shadowRoot));
          };
          walk(document);
          return { url: location.href, title: document.title.slice(0, 200), dialogs: found.slice(0, 5) };
        }),
        10000,
      ),
    );
  } catch (e) {
    out.readError = String(e?.message || e).slice(0, 200);
  }
  try {
    const shot = await withTimeoutMs(page.screenshot({ type: 'jpeg', quality: 45 }), 15000);
    // Firestore caps a document at 1 MiB; a screenshot that would not fit is
    // dropped rather than failing the save.
    if (shot && shot.length < 800 * 1024) out.screenshot = Buffer.from(shot);
    else if (shot) out.screenshotSkipped = `too large (${Math.round(shot.length / 1024)} KB)`;
  } catch (e) {
    out.screenshotSkipped = String(e?.message || e).slice(0, 200);
  }
  return out;
}
const withTimeoutMs = (p, ms) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`timed out after ${ms} ms`)), ms))]);
