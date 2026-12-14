"use client";

import { useEffect, useState } from "react";

export default function ErrorPage() {
  const [waitingForBackend, setWaitingForBackend] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let sawUnavailable = false;
    const check = async () => {
      try {
        const response = await fetch("/api/health", {
          cache: "no-store",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]),
        });
        const body = await response.json();
        if (controller.signal.aborted) return;
        if (response.ok && body.ready === true) {
          // Reload only after an observed outage. Other page errors must not loop.
          if (sawUnavailable) window.location.reload();
          return;
        }
        sawUnavailable = true;
        setWaitingForBackend(true);
      } catch {
        if (controller.signal.aborted) return;
        sawUnavailable = true;
        setWaitingForBackend(true);
      }
      timer = setTimeout(check, 2000);
    };
    void check();
    return () => { controller.abort(); clearTimeout(timer); };
  }, []);

  return (
    <main className="mx-auto max-w-2xl px-6 py-16" role="alert">
      <div className="glass-panel rounded-[28px] px-6 py-10 text-center">
        <h1 className="text-2xl font-semibold text-ink">데이터를 불러오지 못했습니다</h1>
        <p className="mt-3 text-sm leading-6 text-ink/70">
          {waitingForBackend
            ? "데이터 서버의 준비를 기다리고 있습니다. 연결이 복구되면 자동으로 화면을 다시 엽니다."
            : "데이터 요청을 완료하지 못했습니다. 다시 시도해 주세요."}
        </p>
        <button className="button-shell button-primary mt-6" onClick={() => window.location.reload()}>
          다시 시도
        </button>
      </div>
    </main>
  );
}
