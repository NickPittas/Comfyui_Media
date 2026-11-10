// Compact single-source editorial timeline for Media Load Video/Sequence.
// The selection is inclusive and uses source-frame indices throughout.
export function createMediaTimeline({ onScrub, onCommit }) {
    const HEIGHT = 164;

    const make = (tag, parent, styles = {}) => {
        const el = document.createElement(tag);
        Object.assign(el.style, styles);
        if (parent) parent.append(el);
        return el;
    };
    const root = make("div", null, {
        width: "100%", minWidth: "0", height: HEIGHT + "px", boxSizing: "border-box",
        padding: "6px", overflow: "hidden", color: "var(--fg-color, #ddd)",
        background: "var(--comfy-input-bg, #181818)", border: "1px solid var(--border-color, #444)",
        borderRadius: "6px", font: "12px system-ui, sans-serif", userSelect: "none",
    });
    root.className = "media-timeline";
    root.dir = "ltr";
    root.setAttribute("aria-label", "Source video timeline");
    const css = make("style", root);
    css.textContent = ".media-timeline button:focus-visible{outline:2px solid #e5eeff;outline-offset:1px;z-index:8}.media-timeline button:disabled{opacity:.35;cursor:default!important}.media-timeline .mt-control:hover:not(:disabled){background:rgba(255,255,255,.11)!important}.media-timeline .mt-handle:hover:not(:disabled){filter:brightness(1.3)}";

    const header = make("div", root, {
        display: "flex", alignItems: "center", gap: "4px", height: "24px", minWidth: "0",
    });
    const sourceLabel = make("div", header, {
        flex: "1 1 auto", minWidth: "0", overflow: "hidden", textOverflow: "ellipsis",
        whiteSpace: "nowrap", font: "10px system-ui, sans-serif", fontWeight: "600", letterSpacing: ".04em",
        color: "rgba(225,230,238,.82)",
    });
    sourceLabel.textContent = "SOURCE TIMELINE";
    const control = (text, title, width = 24) => {
        const button = make("button", header, {
            flex: "0 0 " + width + "px", width: width + "px", height: "23px", padding: "0",
            borderRadius: "3px", font: "12px system-ui, sans-serif", lineHeight: "21px", cursor: "pointer",
        });
        button.type = "button";
        button.className = "mt-control";
        button.textContent = text;
        button.title = title;
        button.setAttribute("aria-label", title);
        return button;
    };
    const zoomOut = control("−", "Zoom out", 26);
    const zoomIn = control("+", "Zoom in around playhead", 26);
    const fit = control("Fit", "Show the full source", 34);
    const all = control("All", "Select the full source range", 34);

    const playRow = make("div", root, {
        display: "flex", alignItems: "center", gap: "4px", height: "23px", marginTop: "2px", minWidth: "0",
    });
    const playReadout = make("div", playRow, {
        flex: "1 1 auto", height: "20px", lineHeight: "20px", minWidth: "0", overflow: "hidden",
        textOverflow: "ellipsis", whiteSpace: "nowrap", font: "10px ui-monospace, SFMono-Regular, Menlo, monospace",
    });
    const markControl = (icon, title, color) => {
        const button = make("button", playRow, {
            flex: "0 0 24px", width: "24px", height: "22px", padding: "0", border: "0",
            borderRadius: "3px", background: "transparent", color, font: "16px ui-monospace, SFMono-Regular, Menlo, monospace",
            lineHeight: "20px", cursor: "pointer",
        });
        button.type = "button";
        button.className = "mt-control";
        button.disabled = true;
        button.textContent = icon;
        button.title = title;
        button.setAttribute("aria-label", title);
        return button;
    };
    const markIn = markControl("[", "Set IN to playhead", "#78d89b");
    const markOut = markControl("]", "Set OUT to playhead", "#f1ae6b");
    const ruler = make("div", root, {
        position: "relative", height: "28px", marginTop: "2px", overflow: "hidden",
        color: "rgba(225,230,238,.68)", font: "10px ui-monospace, SFMono-Regular, Menlo, monospace",
    });
    const tickLayer = make("div", ruler, { position: "absolute", inset: "0" });
    const playLine = make("div", null, {
        position: "absolute", top: "0", bottom: "0", left: "0", width: "1px", zIndex: "2",
        background: "rgba(106,169,255,.8)", boxShadow: "0 0 3px rgba(106,169,255,.75)", pointerEvents: "none",
    });
    const rail = make("div", root, {
        position: "relative", height: "42px", marginTop: "2px", overflow: "hidden",
        borderRadius: "4px", background: "#11151b", boxShadow: "inset 0 0 0 1px rgba(255,255,255,.12)",
        touchAction: "none", cursor: "crosshair",
    });
    const selection = make("div", rail, {
        position: "absolute", top: "0", bottom: "0", background: "rgba(106,169,255,.22)",
        borderLeft: "1px solid rgba(130,190,255,.7)", borderRight: "1px solid rgba(130,190,255,.7)",
        boxSizing: "border-box", pointerEvents: "none",
    });
    const leftShade = make("div", rail, {
        position: "absolute", inset: "0 auto 0 0", background: "rgba(0,0,0,.43)", pointerEvents: "none",
    });
    const rightShade = make("div", rail, {
        position: "absolute", inset: "0 0 0 auto", background: "rgba(0,0,0,.43)", pointerEvents: "none",
    });

    const makeHandle = (name, color, title, lane) => {
        const button = make("button", rail, {
            position: "absolute", top: lane === "in" ? "0" : "21px", width: "24px", height: "21px", padding: "0",
            display: "grid", placeItems: "center", transform: "translateX(-50%)", border: "0",
            background: "transparent", cursor: "ew-resize", touchAction: "none", zIndex: "4",
        });
        button.type = "button";
        button.className = "mt-handle";
        button.dataset.control = "range";
        button.setAttribute("role", "slider");
        button.setAttribute("aria-label", name + " frame");
        button.title = title;
        const grip = make("span", button, {
            width: "5px", height: "14px", borderRadius: "3px", background: color,
            boxShadow: "0 0 0 1px rgba(0,0,0,.55), 0 0 5px " + color,
        });
        grip.setAttribute("aria-hidden", "true");
        return button;
    };
    const inHandle = makeHandle("IN", "#78d89b", "Drag to set inclusive IN frame", "in");
    const outHandle = makeHandle("OUT", "#f1ae6b", "Drag to set inclusive OUT frame", "out");
    const playhead = make("button", ruler, {
        position: "absolute", top: "0", width: "18px", height: "28px", padding: "0",
        display: "grid", placeItems: "start center", transform: "translateX(-50%)",
        border: "0", background: "transparent", cursor: "ew-resize", touchAction: "none", zIndex: "5",
    });
    playhead.type = "button";
    playhead.className = "mt-handle";
    playhead.dataset.control = "playhead";
    playhead.setAttribute("role", "slider");
    playhead.setAttribute("aria-label", "Preview playhead");
    playhead.title = "Drag or use arrow keys to scrub the source preview";
    make("span", playhead, {
        width: "0", height: "0", borderLeft: "5px solid transparent", borderRight: "5px solid transparent",
        borderTop: "8px solid #6aa9ff", filter: "drop-shadow(0 0 2px rgba(106,169,255,.8))",
    });
    rail.prepend(playLine);

    const footer = make("div", root, {
        display: "flex", alignItems: "center", gap: "7px", height: "22px", marginTop: "4px",
        minWidth: "0", overflow: "hidden", font: "10px ui-monospace, SFMono-Regular, Menlo, monospace",
    });
    const rangeText = make("div", footer, {
        flex: "0 1 auto", minWidth: "0", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
    });
    const metadataText = make("div", footer, {
        flex: "1 1 auto", minWidth: "0", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
        textAlign: "right", color: "rgba(225,230,238,.72)",
    });

    let info = {};
    let sourceKey;
    let sourceCount = 0;
    let fps = null;
    let frameTimes;
    let first = 0;
    let last = 0;
    let playFrame = 0;
    let viewStart = 0;
    let viewEnd = 0;
    let provisional = false;
    let activeRange = null;
    let activeScrub = null;

    const clamp = (value, lo, hi) => Math.max(lo, Math.min(hi, value));
    const intValue = (value, fallback) => {
        const number = Number(value);
        return Number.isFinite(number) ? Math.floor(number) : fallback;
    };
    const padded = (value, length = 2) => String(value).padStart(length, "0");
    const timecode = (seconds, millis = true) => {
        if (!Number.isFinite(seconds) || seconds < 0) return "time n/a";
        const totalMillis = Math.round(seconds * 1000);
        const roundedSeconds = Math.floor(totalMillis / 1000);
        const hours = Math.floor(roundedSeconds / 3600);
        const minutes = Math.floor((roundedSeconds % 3600) / 60);
        const whole = roundedSeconds % 60;
        const base = hours > 0
            ? padded(hours) + ":" + padded(minutes) + ":" + padded(whole)
            : padded(minutes) + ":" + padded(whole);
        return millis ? base + "." + padded(totalMillis % 1000, 3) : base;
    };
    const frameTime = (frame) => fps ? timecode(frameTimes?.[frame] ?? frame / fps) : "time n/a";
    const span = () => Math.max(1, viewEnd - viewStart + 1);
    const framePosition = (frame) => ((frame - viewStart + 0.5) / span()) * 100;
    const edgePosition = (frameEdge) => ((frameEdge - viewStart) / span()) * 100;
    const updateSlider = (element, value, minimum, maximum, valueText) => {
        element.setAttribute("aria-valuemin", String(minimum));
        element.setAttribute("aria-valuemax", String(maximum));
        element.setAttribute("aria-valuenow", String(value));
        element.setAttribute("aria-valuetext", valueText);
    };
    const niceStep = (raw) => {
        const safe = Math.max(1e-9, raw);
        const power = Math.pow(10, Math.floor(Math.log10(safe)));
        const normalized = safe / power;
        const scale = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
        return scale * power;
    };
    const drawTicks = () => {
        tickLayer.replaceChildren();
        if (!sourceCount) return;
        const visibleFrames = span();
        if (fps && !frameTimes) {
            const startSeconds = viewStart / fps;
            const endSeconds = (viewEnd + 1) / fps;
            const step = niceStep((endSeconds - startSeconds) / 4);
            let seconds = Math.ceil((startSeconds - 1e-9) / step) * step;
            let count = 0;
            while (seconds <= endSeconds + 1e-9 && count < 8) {
                const frame = clamp(Math.round(seconds * fps), viewStart, viewEnd);
                const x = framePosition(frame);
                if (x >= 0 && x <= 100) {
                    const tick = make("div", tickLayer, {
                        position: "absolute", left: x + "%", top: "0", height: "100%",
                        transform: x > 96 ? "translateX(-100%)" : x < 4 ? "none" : "translateX(-50%)",
                        whiteSpace: "nowrap",
                    });
                    const mark = make("span", tick, {
                        display: "block", width: "1px", height: "4px", margin: "0 auto 1px",
                        background: "rgba(220,226,236,.42)",
                    });
                    mark.setAttribute("aria-hidden", "true");
                    const tickLabel = step < 1
                        ? seconds.toFixed(Math.min(3, Math.max(1, Math.ceil(-Math.log10(step))))) + "s"
                        : timecode(seconds, false);
                    make("span", tick).textContent = tickLabel;
                }
                seconds += step;
                count++;
            }
        } else {
            const step = Math.max(1, Math.round(niceStep(visibleFrames / 4)));
            let frame = Math.ceil(viewStart / step) * step;
            let count = 0;
            while (frame <= viewEnd && count < 8) {
                const x = framePosition(frame);
                const tick = make("div", tickLayer, {
                    position: "absolute", left: x + "%", top: "0", height: "100%",
                    transform: x > 96 ? "translateX(-100%)" : x < 4 ? "none" : "translateX(-50%)",
                    whiteSpace: "nowrap",
                });
                make("span", tick, { display: "block", width: "1px", height: "4px", margin: "0 auto 1px", background: "rgba(220,226,236,.42)" });
                make("span", tick).textContent = "F" + frame;
                frame += step;
                count++;
            }
        }
    };
    const setHandlePosition = (element, frame) => {
        const x = clamp(framePosition(frame), 0, 100);
        element.style.left = x + "%";
    };
    const renderPlayhead = () => {
        const hasFrames = sourceCount > 0;
        const safeLastIndex = Math.max(0, sourceCount - 1);
        playFrame = hasFrames ? clamp(playFrame, 0, safeLastIndex) : 0;
        const x = clamp(framePosition(playFrame), 0, 100);
        playhead.style.left = x + "%";
        playLine.style.left = x + "%";
        playhead.disabled = !hasFrames;
        updateSlider(playhead, playFrame, 0, safeLastIndex, "Frame " + playFrame + ", " + frameTime(playFrame));
        playReadout.textContent = hasFrames
            ? "F " + playFrame + " / " + safeLastIndex + " · " + frameTime(playFrame)
            : "No source frames";
    };
    const renderSelection = () => {
        const hasFrames = sourceCount > 0;
        const safeLastIndex = Math.max(0, sourceCount - 1);
        const left = clamp(edgePosition(first), 0, 100);
        const right = clamp(edgePosition(last + 1), 0, 100);
        selection.style.left = Math.min(left, right) + "%";
        selection.style.width = Math.max(0, right - left) + "%";
        leftShade.style.width = left + "%";
        rightShade.style.width = (100 - right) + "%";
        setHandlePosition(inHandle, first);
        setHandlePosition(outHandle, last);
        inHandle.disabled = outHandle.disabled = !hasFrames;
        updateSlider(inHandle, first, 0, last, "Frame " + first + ", " + frameTime(first));
        updateSlider(outHandle, last, first, safeLastIndex, "Frame " + last + ", " + frameTime(last));
        rangeText.textContent = hasFrames
            ? "IN " + first + " · OUT " + last
            : "IN — · OUT —";
        const metadata = [];
        if (provisional) metadata.push((last - first + 1) + " sel · pending");
        else if (info.selected_count != null) metadata.push(info.selected_count + " sel");
        if (!provisional && info.generated_count != null) metadata.push(info.generated_count + " gen");
        if (!provisional && info.snapped_last_frame != null && Number(info.snapped_last_frame) !== last)
            metadata.push("snap OUT " + info.snapped_last_frame);
        if (info.preset) metadata.push(String(info.preset));
        metadataText.textContent = metadata.join(" · ");
    };
    const render = () => {
        fit.disabled = all.disabled = !sourceCount;
        markIn.disabled = markOut.disabled = !sourceCount;
        zoomIn.disabled = !sourceCount || span() <= Math.min(2, sourceCount);
        zoomOut.disabled = !sourceCount || span() >= sourceCount;
        sourceLabel.textContent = fps ? `SOURCE TIMELINE · ${Number(fps.toFixed(3))} FPS` : "SOURCE TIMELINE";
        renderSelection();
        drawTicks();
        renderPlayhead();
    };
    const pointerFrame = (event) => {
        const rect = rail.getBoundingClientRect();
        if (!rect.width || !sourceCount) return playFrame;
        const fraction = clamp((event.clientX - rect.left) / rect.width, 0, 0.999999999);
        return clamp(viewStart + Math.floor(fraction * span()), 0, sourceCount - 1);
    };
    const notifyScrub = (frame) => {
        const next = clamp(intValue(frame, playFrame), 0, Math.max(0, sourceCount - 1));
        const changed = next !== playFrame;
        playFrame = next;
        renderPlayhead();
        if (changed) onScrub(playFrame);
    };
    const beginScrub = (frame, captureTarget, pointerId) => {
        if (!sourceCount) return;
        playFrame = clamp(frame, 0, sourceCount - 1);
        activeScrub = { target: captureTarget, pointerId };
        try { captureTarget.setPointerCapture(pointerId); } catch {}
        renderPlayhead();
        onScrub(playFrame);
    };
    const endScrub = (pointerId) => {
        if (!activeScrub || (pointerId != null && activeScrub.pointerId !== pointerId)) return;
        const ended = activeScrub;
        activeScrub = null;
        try {
            if (ended.target.hasPointerCapture(ended.pointerId)) ended.target.releasePointerCapture(ended.pointerId);
        } catch {}
    };
    const setViewAroundPlayhead = (newVisible) => {
        const size = clamp(Math.floor(newVisible), Math.min(2, sourceCount), sourceCount);
        const start = clamp(playFrame - Math.floor((size - 1) / 2), 0, sourceCount - size);
        viewStart = start;
        viewEnd = start + size - 1;
        render();
    };
    const rangeChanged = (which, frame) => {
        if (!sourceCount) return false;
        const next = clamp(frame, 0, sourceCount - 1);
        const beforeFirst = first;
        const beforeLast = last;
        if (which === "in") first = Math.min(next, last);
        else last = Math.max(next, first);
        if (first === beforeFirst && last === beforeLast) return false;
        provisional = true;
        renderSelection();
        notifyScrub(which === "in" ? first : last);
        return true;
    };
    const markRange = (which) => {
        if (!sourceCount) return;
        const beforeFirst = first;
        const beforeLast = last;
        if (which === "in") {
            first = playFrame;
            if (first > last) last = first;
        } else {
            last = playFrame;
            if (last < first) first = last;
        }
        if (first === beforeFirst && last === beforeLast) return;
        provisional = true;
        const snappedLast = onCommit(first, last);
        if (Number.isInteger(snappedLast)) last = clamp(snappedLast, first, sourceCount - 1);
        renderSelection();
    };
    const keyTarget = (event, current, min, max) => {
        let delta = 0;
        if (event.key === "ArrowLeft" || event.key === "ArrowDown") delta = -1;
        else if (event.key === "ArrowRight" || event.key === "ArrowUp") delta = 1;
        else if (event.key === "PageDown") delta = -10;
        else if (event.key === "PageUp") delta = 10;
        else if (event.key === "Home") return min;
        else if (event.key === "End") return max;
        else return null;
        if (event.shiftKey && Math.abs(delta) === 1) delta *= 10;
        return clamp(current + delta, min, max);
    };

    for (const handle of [inHandle, outHandle]) {
        const isIn = handle === inHandle;
        const which = isIn ? "in" : "out";
        handle.addEventListener("pointerdown", (event) => {
            if (event.button !== 0 || !sourceCount || activeRange) return;
            activeRange = { pointerId: event.pointerId, target: handle, changed: false };
            try { handle.setPointerCapture(event.pointerId); } catch {}
        });
        handle.addEventListener("pointermove", (event) => {
            if (!activeRange || activeRange.target !== handle || activeRange.pointerId !== event.pointerId) return;
            if (rangeChanged(which, pointerFrame(event))) activeRange.changed = true;
        });
        const finishRange = (event) => {
            if (!activeRange || activeRange.target !== handle || activeRange.pointerId !== event.pointerId) return;
            const changed = activeRange.changed;
            activeRange = null;
            try { if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId); } catch {}
            if (changed) onCommit(first, last);
        };
        handle.addEventListener("pointerup", finishRange);
        handle.addEventListener("pointercancel", finishRange);
        handle.addEventListener("keydown", (event) => {
            if (!sourceCount) return;
            const next = isIn ? keyTarget(event, first, 0, last) : keyTarget(event, last, first, sourceCount - 1);
            if (next == null) return;
            event.preventDefault();
            event.stopPropagation();
            if (rangeChanged(which, next)) onCommit(first, last);
        });
    }

    for (const target of [rail, ruler, playhead]) {
        target.addEventListener("pointerdown", (event) => {
            if (event.button !== 0 || !sourceCount || activeScrub) return;
            if (target !== playhead && event.target.closest("[data-control]")) return;
            beginScrub(pointerFrame(event), target, event.pointerId);
        });
        target.addEventListener("pointermove", (event) => {
            if (activeScrub?.target === target && activeScrub.pointerId === event.pointerId) {
                notifyScrub(pointerFrame(event));
            }
        });
        for (const eventName of ["pointerup", "pointercancel"]) {
            target.addEventListener(eventName, (event) => {
                if (activeScrub?.target === target) endScrub(event.pointerId);
            });
        }
    }
    playhead.addEventListener("keydown", (event) => {
        if (!sourceCount) return;
        const next = keyTarget(event, playFrame, 0, sourceCount - 1);
        if (next == null) return;
        event.preventDefault();
        event.stopPropagation();
        notifyScrub(next);
    });
    zoomIn.onclick = () => setViewAroundPlayhead(Math.max(2, Math.floor(span() / 2)));
    zoomOut.onclick = () => setViewAroundPlayhead(Math.min(sourceCount, span() * 2));
    fit.onclick = () => { viewStart = 0; viewEnd = sourceCount - 1; render(); };
    all.onclick = () => {
        if (!sourceCount) return;
        first = 0;
        last = sourceCount - 1;
        provisional = true;
        render();
        onCommit(0, -1);
    };
    markIn.onclick = () => markRange("in");
    markOut.onclick = () => markRange("out");

    for (const eventName of ["pointerdown", "pointerup", "pointermove", "pointercancel", "mousedown", "mouseup", "click", "dblclick", "wheel"])
        root.addEventListener(eventName, (event) => event.stopPropagation());

    const update = (nextInfo = {}) => {
        info = nextInfo && typeof nextInfo === "object" ? nextInfo : {};
        const nextKey = info.preview_url ?? info.source_url ?? null;
        const changedSource = nextKey !== sourceKey;
        const oldCount = sourceCount;
        const nextCount = Math.max(0, intValue(info.source_count, 0));
        if (changedSource) {
            activeRange = null;
            endScrub();
            sourceKey = nextKey;
            frameTimes = undefined;
            sourceCount = nextCount;
            first = clamp(intValue(info.first_frame, 0), 0, Math.max(0, sourceCount - 1));
            last = sourceCount > 0
                ? clamp(intValue(info.source_last_frame, sourceCount - 1), first, sourceCount - 1)
                : 0;
            playFrame = 0;
            viewStart = 0;
            viewEnd = Math.max(0, sourceCount - 1);
        } else {
            sourceCount = nextCount;
            if (sourceCount !== oldCount) {
                first = clamp(first, 0, Math.max(0, sourceCount - 1));
                last = clamp(last, first, Math.max(0, sourceCount - 1));
                playFrame = clamp(playFrame, 0, Math.max(0, sourceCount - 1));
                const visible = Math.min(span(), Math.max(1, sourceCount));
                viewStart = clamp(viewStart, 0, Math.max(0, sourceCount - visible));
                viewEnd = sourceCount > 0 ? Math.min(sourceCount - 1, viewStart + visible - 1) : 0;
            }
            if (sourceCount > 0 && !activeRange) {
                first = clamp(intValue(info.first_frame, first), 0, sourceCount - 1);
                last = clamp(intValue(info.source_last_frame, last), first, sourceCount - 1);
            }
        }
        const sourceFps = Number(info.source_fps);
        fps = Number.isFinite(sourceFps) && sourceFps > 0 ? sourceFps : null;
        if (!activeRange) provisional = false;
        render();
    };
    const setPlayhead = (frame) => {
        playFrame = sourceCount > 0 ? clamp(intValue(frame, playFrame), 0, sourceCount - 1) : 0;
        renderPlayhead();
    };
    const setFrameTimes = (times) => {
        frameTimes = times;
        render();
    };
    return { element: root, height: HEIGHT, update, setPlayhead, setFrameTimes };
}
