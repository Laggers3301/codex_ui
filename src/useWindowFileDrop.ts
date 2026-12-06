import { useEffect, useRef, useState } from "react";

const hasFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes("Files");

/**
 * Files dragged anywhere over the window. Without this, dropping a file outside
 * the composer makes the browser open it and replace the whole app.
 *
 * - dragover/drop carrying files are always `preventDefault`ed.
 * - Over `excluded` areas (panels with their own content) nothing is shown or uploaded.
 * - A drop another handler already consumed (the composer's own onDrop) is not uploaded twice.
 * Returns whether the full-window drop overlay should show.
 */
export function useWindowFileDrop(enabled: boolean, excluded: string, onFiles: (files: FileList) => void): boolean {
  const [active, setActive] = useState(false);
  const onFilesRef = useRef(onFiles);
  onFilesRef.current = onFiles;
  useEffect(() => {
    let idle = 0;
    const stop = () => { window.clearTimeout(idle); setActive(false); };
    const blocked = (event: DragEvent) => !enabled || (event.target instanceof Element && Boolean(event.target.closest(excluded)));
    const over = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      if (blocked(event)) {
        if (event.dataTransfer && !event.defaultPrevented) event.dataTransfer.dropEffect = "none";
        stop();
        return;
      }
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      setActive(true);
      // dragover repeats while the pointer rests; a drag that ends elsewhere must not leave the overlay up.
      window.clearTimeout(idle);
      idle = window.setTimeout(stop, 1200);
    };
    const leave = (event: DragEvent) => { if (hasFiles(event) && !event.relatedTarget) stop(); };
    const drop = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      const handled = event.defaultPrevented;
      event.preventDefault();
      stop();
      if (handled || blocked(event)) return;
      const files = event.dataTransfer?.files;
      if (files?.length) onFilesRef.current(files);
    };
    window.addEventListener("dragenter", over);
    window.addEventListener("dragover", over);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    window.addEventListener("dragend", stop);
    return () => {
      window.clearTimeout(idle);
      window.removeEventListener("dragenter", over);
      window.removeEventListener("dragover", over);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
      window.removeEventListener("dragend", stop);
    };
  }, [enabled, excluded]);
  return enabled && active;
}
