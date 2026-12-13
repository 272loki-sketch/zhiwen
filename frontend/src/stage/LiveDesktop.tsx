import { useLayoutEffect, useRef } from "react";
import { tr } from "@/i18n";
import { viewerUrl } from "@/lib/novnc";

export function LiveDesktop({ sessionId, fill }: { sessionId: string; fill: boolean }) {
  const frameRef = useRef<HTMLIFrameElement>(null);

  useLayoutEffect(() => {
    const frame = frameRef.current;
    const pane = frame?.parentElement;
    if (!frame || !pane || !fill || new URL(frame.src).origin !== window.location.origin) return;

    let canvas: HTMLCanvasElement | null = null;
    const reset = () => {
      canvas = null;
      frame.style.removeProperty("width");
      frame.style.removeProperty("height");
      frame.style.removeProperty("transform");
    };
    const resize = () => {
      if (!canvas?.width || !canvas.height || !pane.clientWidth || !pane.clientHeight) return;
      const { width, height } = canvas;
      frame.style.width = `${width}px`;
      frame.style.height = `${height}px`;
      frame.style.transform = `scale(${pane.clientWidth / width}, ${pane.clientHeight / height})`;
    };
    const paneObserver = new ResizeObserver(resize);
    const canvasObserver = new MutationObserver(resize);

    const attach = () => {
      canvasObserver.disconnect();
      reset();
      const doc = frame.contentDocument;
      if (!doc?.querySelector("#banner.hidden")) return;
      canvas = doc.querySelector("#screen canvas");
      if (!canvas) return;
      canvasObserver.observe(canvas, { attributeFilter: ["width", "height"] });
      resize();
    };
    const onState = (event: MessageEvent) => {
      if (event.source !== frame.contentWindow || event.origin !== window.location.origin) return;
      if (event.data?.source === "autowb_novnc" && event.data.type === "novnc_state") attach();
    };

    paneObserver.observe(pane);
    frame.addEventListener("load", attach);
    window.addEventListener("message", onState);
    attach();
    return () => {
      paneObserver.disconnect();
      canvasObserver.disconnect();
      frame.removeEventListener("load", attach);
      window.removeEventListener("message", onState);
      reset();
    };
  }, [fill, sessionId]);

  return (
    <iframe
      ref={frameRef}
      title={tr("Camoufox 实时画面")}
      src={viewerUrl(sessionId)}
      className="absolute inset-0 block h-full w-full origin-top-left border-0"
      allow="clipboard-read; clipboard-write"
    />
  );
}
