// A live view of the job queue, instead of re-reading it every poll.
//
// Until 2026-12-28 claimNext read EVERY queued job (up to 200) every 5 s, and
// opened a transaction for each due job a lock held back. With ~90 accounts the
// autopilot keeps 100–200 sessions queued, so the agent alone read ~2.5 million
// documents a day (Firestore monitoring, 28 Dec) — the whole of that month's
// bill. A listener is billed only for documents that are added or change, plus
// one read of the whole set when it (re)starts.
//
// Two listeners: `queued` (the candidates) and `posting` (what is running, so a
// candidate a lock would block is skipped WITHOUT a transaction). Neither decides
// anything on its own: claimNext still claims inside a transaction that re-reads
// the candidate and the running set, so a stale view can only cost a retry,
// never a double claim.
//
// Safety net — the one way this could go wrong is a listener that stops
// delivering without an error, which would leave the agent idle with work
// queued. So every CHECK_MS it counts the queue on the server (a count costs one
// read) and, if that disagrees with the view, starts the listeners again. Until
// both listeners have delivered their first snapshot, `ready` is false and the
// caller reads the queue the old way.

const CHECK_MS = 10 * 60_000;
const RETRY_MS = 15_000;

export function createQueueWatch({ db, log = () => {} }) {
  const jobs = () => db.collection('jobs');
  const queued = new Map(); // id -> { ref, id, data }
  const posting = new Map();
  let got = { queued: false, posting: false };
  let unsubs = [];
  let stopped = false;
  let checkTimer = null;
  let retryTimer = null;
  let restarts = 0;

  const apply = (map, which) => (snap) => {
    for (const ch of snap.docChanges()) {
      if (ch.type === 'removed') map.delete(ch.doc.id);
      else map.set(ch.doc.id, { ref: ch.doc.ref, id: ch.doc.id, data: ch.doc.data() });
    }
    got[which] = true;
  };

  function subscribe() {
    unsubscribe();
    queued.clear();
    posting.clear();
    got = { queued: false, posting: false };
    const onError = (which) => (e) => {
      log(`queue view: the ${which} listener stopped (${e?.message || e}) — reading the queue directly until it is back.`);
      got[which] = false;
      scheduleRetry();
    };
    unsubs = [
      jobs().where('status', '==', 'queued').onSnapshot(apply(queued, 'queued'), onError('queued')),
      jobs().where('status', '==', 'posting').onSnapshot(apply(posting, 'posting'), onError('posting')),
    ];
  }

  function unsubscribe() {
    for (const u of unsubs) {
      try {
        u();
      } catch {
        /* already gone */
      }
    }
    unsubs = [];
  }

  function scheduleRetry() {
    if (stopped || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (stopped) return;
      restarts += 1;
      subscribe();
    }, RETRY_MS);
  }

  async function check() {
    if (stopped || !got.queued) return;
    try {
      const n = (await jobs().where('status', '==', 'queued').count().get()).data().count;
      if (n !== queued.size) {
        log(`queue view: ${queued.size} in view but ${n} queued on the server — starting the listeners again.`);
        restarts += 1;
        subscribe();
      }
    } catch (e) {
      log(`queue view: the safety count failed (${e.message}) — will try again.`);
    }
  }

  return {
    start() {
      stopped = false;
      subscribe();
      checkTimer = setInterval(() => void check(), CHECK_MS);
      checkTimer.unref?.();
    },
    stop() {
      stopped = true;
      if (checkTimer) clearInterval(checkTimer);
      if (retryTimer) clearTimeout(retryTimer);
      unsubscribe();
    },
    /** True once both listeners have delivered; until then, read directly. */
    get ready() {
      return !stopped && got.queued && got.posting;
    },
    queuedDocs: () => [...queued.values()],
    postingDocs: () => [...posting.values()],
    get restarts() {
      return restarts;
    },
    _check: check, // tests
  };
}
