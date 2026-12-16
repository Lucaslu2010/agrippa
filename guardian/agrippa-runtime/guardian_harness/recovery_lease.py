"""Keep a claimed restore fenced while disk/import/eager-build work is in progress."""
from contextvars import copy_context
import threading


class RecoveryLease:
    def __init__(self, renew, *, interval=5.0):
        self.renew, self.interval = renew, interval
        self.stop = threading.Event()
        self.failed = threading.Event()
        self.thread = None
        self.lock = threading.Lock()

    def check(self):
        with self.lock:
            if self.failed.is_set():
                raise RuntimeError('recovery lease lost; runtime must remain paused')
            try:
                self.renew()
            except Exception:
                self.failed.set()
                raise RuntimeError('recovery lease lost; runtime must remain paused') from None

    def _run(self):
        while not self.stop.wait(self.interval):
            try:
                self.check()
            except RuntimeError:
                return

    def __enter__(self):
        self.check()
        context = copy_context()
        self.thread = threading.Thread(target=lambda: context.run(self._run), daemon=True,
                                       name='guardian-recovery-lease')
        self.thread.start()
        return self

    def __exit__(self, kind, *_):
        self.stop.set()
        self.thread.join(timeout=25)
        # A stuck backend cannot authorize the caller to continue recovery.
        if self.thread.is_alive():
            self.failed.set()
        if kind is None and self.failed.is_set():
            raise RuntimeError('recovery lease lost; runtime must remain paused')
