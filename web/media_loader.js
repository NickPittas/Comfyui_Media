// Media Load Video/Sequence — live metadata and range preview, no workflow run required.
import { app } from "../../scripts/app.js";
import { createMediaTimeline } from "./media_timeline.js";

function ensureStatusWidget(node) {
    let widget = node.widgets?.find((w) => w.name === "status");
    if (widget) return widget;
    const element = document.createElement("section");
    Object.assign(element.style, {
        width: "100%", minWidth: "0", padding: "8px",
        color: "var(--fg-color, #ddd)", background: "var(--comfy-input-bg, #181818)",
        border: "1px solid var(--border-color, #444)", borderRadius: "7px",
        font: "11px ui-monospace, SFMono-Regular, Menlo, monospace",
        boxSizing: "border-box", overflow: "hidden", pointerEvents: "none",
    });
    const statusHeight = () => 154;
    widget = node.addDOMWidget("status", "media-status", element, {
        serialize: false, canvasOnly: false, hideOnZoom: false,
        getMinHeight: statusHeight, getMaxHeight: statusHeight, getHeight: statusHeight,
    });
    widget.computeSize = () => [0, statusHeight()];
    widget.computeLayoutSize = undefined;
    widget.serialize = false;
    renderMessage(node, "Inspecting source…");
    requestAnimationFrame(() => node.setSize?.([
        Math.max(node.size[0], 360), Math.max(node.size[1], node.computeSize()[1]),
    ]));
    return widget;
}

function renderMessage(node, value) {
    const element = ensureStatusWidget(node).element;
    element.replaceChildren();
    const message = document.createElement("div");
    message.textContent = String(value);
    Object.assign(message.style, { padding: "10px", opacity: "0.75", textAlign: "center" });
    element.append(message);
    node.setDirtyCanvas?.(true, true);
}

function metadataCard(title, accent, rows) {
    const card = document.createElement("div");
    Object.assign(card.style, {
        minWidth: "0", padding: "7px", borderRadius: "5px",
        background: "color-mix(in srgb, var(--comfy-input-bg, #181818) 82%, white 18%)",
        borderTop: `2px solid ${accent}`,
    });
    const heading = document.createElement("strong");
    heading.textContent = title;
    Object.assign(heading.style, { display: "block", marginBottom: "6px", color: accent, letterSpacing: "0.06em" });
    const grid = document.createElement("div");
    Object.assign(grid.style, { display: "grid", gridTemplateColumns: "auto minmax(0, 1fr)", gap: "3px 7px" });
    for (const [label, value] of rows) {
        const key = document.createElement("span"); key.textContent = label; key.style.opacity = "0.62";
        const data = document.createElement("span"); data.textContent = value;
        Object.assign(data.style, { textAlign: "right", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" });
        grid.append(key, data);
    }
    card.append(heading, grid);
    return card;
}

function renderInfo(node, info) {
    const element = ensureStatusWidget(node).element;
    const cards = document.createElement("div");
    Object.assign(cards.style, { display: "grid", gridTemplateColumns: "1fr 1fr", gap: "7px" });
    const sourceDuration = info.source_duration == null ? "n/a" : `${info.source_duration.toFixed(3)} s`;
    const sourceFps = info.source_fps == null ? "n/a" : info.source_fps.toFixed(3);
    const fpsMode = Number(widget(node, "output_fps").value) === 0 ? " (Auto)" : "";
    const outputFps = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 7 }).format(info.output_fps);
    cards.append(
        metadataCard("ORIGINAL", "#6aa9ff", [
            ["Frames", String(info.source_count)], ["Duration", sourceDuration],
            ["Size", `${info.source_width} × ${info.source_height}`], ["FPS", sourceFps],
        ]),
        metadataCard("GENERATED", "#78d89b", [
            ["Frames", String(info.generated_count)], ["Duration", `${info.generated_duration.toFixed(3)} s`],
            ["Size", `${info.generated_width} × ${info.generated_height}`], ["FPS", outputFps + fpsMode],
        ]),
    );
    const selection = document.createElement("div");
    selection.textContent = `IN ${info.first_frame}  ·  OUT ${info.source_last_frame}  ·  ${info.preset}  ·  ${info.reverse ? "REVERSE" : "FORWARD"}`;
    Object.assign(selection.style, {
        marginTop: "7px", paddingTop: "6px", borderTop: "1px solid var(--border-color, #444)",
        textAlign: "center", opacity: "0.82", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
    });
    element.replaceChildren(cards, selection);
    node.setDirtyCanvas?.(true, true);
}

function widget(node, name) {
    return node.widgets?.find((item) => item.name === name);
}

function repairLegacyWidgetValues(node) {
    const colors = node.widgets?.filter((item) => item.name === "pad_color") ?? [];
    const valid = colors.map((item) => item.value).find((value) => /^#[0-9a-f]{6}$/i.test(value)) ?? "#000000";
    for (const color of colors) color.value = valid;
    const reverse = widget(node, "reverse");
    if (reverse && typeof reverse.value !== "boolean") reverse.value = false;
}

function installVideoUploadPicker(node) {
    let uploadButton = widget(node, "upload");
    const fileWidget = widget(node, "video_file");
    const sourceMode = widget(node, "source_mode");
    if (!fileWidget) return;
    if (!uploadButton) {
        uploadButton = node.addWidget("button", "upload", "Choose MOV/MP4 to upload", () => {}, { serialize: false });
        uploadButton.serialize = false;
    }
    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.accept = ".mov,.mp4,video/quicktime,video/mp4";
    uploadButton.label = "Choose MOV/MP4 to upload";
    fileInput.onchange = async () => {
        const file = fileInput.files?.[0];
        fileInput.value = "";
        if (!file) return;
        if (!/\.(mov|mp4)$/i.test(file.name)) {
            renderMessage(node, "UPLOAD ERROR: choose a MOV or MP4 file");
            return;
        }
        renderMessage(node, `Uploading ${file.name}…`);
        try {
            const result = await new Promise((resolve, reject) => {
                const request = new XMLHttpRequest();
                request.open("POST", `/media-loader/upload?filename=${encodeURIComponent(file.name)}`);
                request.upload.onprogress = (event) => {
                    const total = event.total || file.size;
                    const percent = total ? (event.loaded / total * 100).toFixed(1) : "0.0";
                    renderMessage(node, `UPLOADING ${file.name} · ${percent}% · ${(event.loaded / 1073741824).toFixed(2)} / ${(total / 1073741824).toFixed(2)} GiB`);
                };
                request.onload = () => {
                    let body;
                    try { body = JSON.parse(request.responseText); }
                    catch { reject(new Error(`${request.status} ${request.statusText}`)); return; }
                    if (request.status >= 200 && request.status < 300) resolve(body);
                    else reject(new Error(body.error || `${request.status} ${request.statusText}`));
                };
                request.onerror = () => reject(new Error("network error"));
                request.onabort = () => reject(new Error("upload cancelled"));
                request.send(file);
            });
            const value = result.name;
            const values = fileWidget.options?.values;
            if (Array.isArray(values) && !values.includes(value)) values.push(value);
            const oldFile = fileWidget.value; fileWidget.value = value;
            fileWidget.callback?.(value); node.onWidgetChanged?.(fileWidget.name, value, oldFile, fileWidget);
            if (sourceMode) {
                const oldMode = sourceMode.value; sourceMode.value = "upload";
                sourceMode.callback?.("upload"); node.onWidgetChanged?.(sourceMode.name, "upload", oldMode, sourceMode);
            }
        } catch (error) {
            renderMessage(node, `UPLOAD ERROR: ${error.message}`);
        }
    };
    uploadButton.callback = () => fileInput.click();
    const onRemoved = node.onRemoved;
    node.onRemoved = function () {
        fileInput.onchange = null;
        onRemoved?.apply(this, arguments);
    };
}

function installFrameSnapping(node, changed) {
    const first = widget(node, "first_frame");
    const last = widget(node, "last_frame");
    const preset = widget(node, "preset");
    let snapping = false;

    const alignedLast = (firstFrame, lastFrame) => {
        const divisor = preset.value === "WAN" ? 4 : preset.value === "LTX 2.3" ? 8 : 0;
        if (!divisor || !Number.isInteger(firstFrame) || !Number.isInteger(lastFrame) || lastFrame < firstFrame) {
            return lastFrame;
        }
        return firstFrame + Math.ceil((lastFrame - firstFrame) / divisor) * divisor;
    };
    const snapLast = () => {
        if (snapping) return;
        const lastFrame = Number(last.value);
        const snappedLast = alignedLast(Number(first.value), lastFrame);
        if (snappedLast === lastFrame) return;
        snapping = true;
        last.value = snappedLast;
        node.onWidgetChanged?.(last.name, snappedLast, lastFrame, last);
        snapping = false;
    };

    for (const input of [first, last, preset]) {
        const callback = input.callback;
        input.callback = function (value, ...args) {
            const result = callback?.call(this, value, ...args);
            snapLast();
            changed();
            return result;
        };
    }
    snapLast();
    return (firstFrame, lastFrame) => {
        const oldFirst = first.value;
        const oldLast = last.value;
        const snappedLast = alignedLast(firstFrame, lastFrame);
        if (oldFirst === firstFrame && oldLast === snappedLast) {
            changed();
            return snappedLast;
        }
        app.canvas?.emitBeforeChange?.();
        first.value = firstFrame;
        last.value = snappedLast;
        if (first.value !== oldFirst) node.onWidgetChanged?.(first.name, first.value, oldFirst, first);
        if (last.value !== oldLast) node.onWidgetChanged?.(last.name, last.value, oldLast, last);
        node.graph?.incrementVersion?.();
        app.canvas?.emitAfterChange?.();
        node.setDirtyCanvas?.(true, true);
        changed();
        return snappedLast;
    };
}

function installLiveMedia(node, commitRange) {
    let info;
    let previewVisible = false;
    let probeTimer;
    let loopTimer;
    const previewContainer = document.createElement("div");
    const videoStage = document.createElement("div");
    const video = document.createElement("video");
    Object.assign(previewContainer.style, {
        width: "100%", minWidth: "0", overflow: "hidden", display: "flex", flexDirection: "column",
        borderRadius: "7px", background: "#000", boxSizing: "border-box",
        border: "1px solid var(--border-color, #444)",
    });
    Object.assign(videoStage.style, {
        position: "relative", width: "100%", flex: "1 0 auto", aspectRatio: "16 / 9",
        minHeight: "180px", minWidth: "0", overflow: "hidden", background: "#000",
    });
    Object.assign(video.style, { position: "absolute", inset: "0", width: "100%", height: "100%", objectFit: "contain" });
    video.playsInline = true;
    video.muted = true;
    videoStage.append(video);
    previewContainer.append(videoStage);
    node.videoContainer = previewContainer;
    const margin = 4;
    const chromeHeight = 40 + 2 * margin;
    let aspect = 16 / 9;
    const previewMinHeight = () => {
        if (!previewVisible) return 0;
        const stageWidth = Math.max(0, (node.size[0] || 360) - 2 * margin - 2);
        return Math.max(180, Math.ceil(stageWidth / aspect)) + chromeHeight + timeline.height;
    };
    const previewWidget = node.addDOMWidget("media_preview", "video", previewContainer, {
        serialize: false, canvasOnly: false, hideOnZoom: false, margin,
        getMinHeight: previewMinHeight, getMaxHeight: () => previewVisible ? undefined : 0,
    });
    previewWidget.serialize = false;
    let frameCallback;
    let holdAnimation;
    let reverseAnimation;
    let controlsBar;
    let playButton;
    let muteButton;
    let seekInput;
    let volumeInput;
    let timeLabel;
    let scrubbing = false;
    let resumeAfterScrub = false;
    let requestNumber = 0;
    let pendingSourceTime;
    let activeSource;
    let frameTimes;
    const timeline = createMediaTimeline({
        onScrub: (frame) => {
            if (!info?.source_fps) return;
            clearLoop();
            video.pause();
            pendingSourceTime = (sourceTime(frame) + sourceTime(frame + 1)) / 2;
            if (video.readyState >= 1) seekSource();
            updateControls();
        },
        onCommit: (first, last) => {
            clearLoop();
            video.pause();
            updateControls();
            return commitRange(first, last);
        },
    });

    const seekSource = () => {
        video.currentTime = Math.min(video.duration || Infinity, pendingSourceTime);
        pendingSourceTime = undefined;
        updateSourcePosition();
    };

    const sourceTime = (frame) => frameTimes?.[frame] ?? frame / info.source_fps;
    const sourceFrameAt = (time) => {
        if (!frameTimes) return Math.floor(time * info.source_fps + 0.001);
        let low = 0;
        let high = frameTimes.length - 1;
        while (high - low > 1) {
            const mid = Math.floor((low + high) / 2);
            if (frameTimes[mid] <= time) low = mid;
            else high = mid;
        }
        return low;
    };

    const range = () => {
        if (!info?.source_fps) return;
        return {
            start: sourceTime(info.first_frame),
            last: sourceTime(info.source_last_frame),
            end: sourceTime(info.source_last_frame + 1),
        };
    };

    const generatedDuration = () => Math.max(0, Number(info?.generated_duration) || 0);
    const selectedDuration = () => Math.max(0, Number(info?.selected_count) / Number(info?.output_fps) || 0);
    const formatTime = (seconds) => {
        const value = Math.max(0, Number(seconds) || 0);
        const minutes = Math.floor(value / 60);
        return `${minutes}:${(value % 60).toFixed(1).padStart(4, "0")}`;
    };
    const clearLoop = () => {
        clearTimeout(loopTimer);
        loopTimer = undefined;
        if (holdAnimation) cancelAnimationFrame(holdAnimation);
        if (reverseAnimation !== undefined) cancelAnimationFrame(reverseAnimation);
        holdAnimation = undefined;
        reverseAnimation = undefined;
    };
    const updateControls = () => {
        const playing = !video.paused || Boolean(loopTimer) || reverseAnimation !== undefined;
        if (playButton) {
            playButton.textContent = playing ? "⏸" : "▶";
            playButton.title = playing ? "Pause" : "Play";
        }
        if (muteButton) {
            muteButton.textContent = video.muted || video.volume === 0 ? "🔇" : "🔊";
            muteButton.title = info?.reverse ? "Reverse preview is muted" : video.muted ? "Unmute" : "Mute";
            muteButton.disabled = Boolean(info?.reverse);
            muteButton.style.opacity = info?.reverse ? "0.45" : "1";
        }
        if (volumeInput) {
            volumeInput.value = String(video.volume);
            volumeInput.disabled = Boolean(info?.reverse);
            volumeInput.style.opacity = info?.reverse ? "0.45" : "1";
        }
    };
    const updateTime = (elapsed) => {
        const duration = generatedDuration();
        const current = Math.min(duration, Math.max(0, elapsed));
        if (timeLabel) timeLabel.textContent = `${formatTime(current)} / ${formatTime(duration)}`;
        if (seekInput && !scrubbing) seekInput.value = String(current);
    };
    const updateSourcePosition = () => {
        const bounds = range();
        if (!bounds) return;
        const time = video.currentTime;
        const frame = sourceFrameAt(time);
        timeline.setPlayhead(frame);
        if (frameTimes) {
            const offset = info.reverse ? info.source_last_frame - frame : frame - info.first_frame;
            updateTime(offset / info.output_fps);
            return;
        }
        const elapsed = info.reverse ? bounds.last - time : time - bounds.start;
        updateTime(elapsed / (video.playbackRate || 1));
    };
    const seekToElapsed = (elapsed) => {
        const bounds = range();
        if (!bounds) return;
        const direction = info?.reverse ? -1 : 1;
        const origin = info?.reverse ? bounds.last : bounds.start;
        if (frameTimes) {
            const offset = Math.min(info.selected_count - 1, Math.floor(elapsed * info.output_fps + 0.001));
            const frame = (info.reverse ? info.source_last_frame : info.first_frame) + direction * offset;
            video.currentTime = (sourceTime(frame) + sourceTime(frame + 1)) / 2;
            timeline.setPlayhead(frame);
        } else {
            const time = origin + direction * elapsed * (video.playbackRate || 1);
            video.currentTime = Math.min(bounds.last, Math.max(bounds.start, time));
            timeline.setPlayhead(Math.round(video.currentTime * info.source_fps));
        }
        updateTime(elapsed);
    };
    const restartAtStart = () => {
        clearLoop();
        updateTime(0);
        playFromElapsed(0);
    };
    const holdThenRestart = (elapsed) => {
        const duration = generatedDuration();
        const remaining = Math.max(0, duration - elapsed);
        video.pause();
        seekToElapsed(selectedDuration());
        updateTime(elapsed);
        if (remaining <= 0.001) return restartAtStart();
        const started = performance.now();
        const tick = (now) => {
            if (!loopTimer) return;
            updateTime(Math.min(duration, elapsed + (now - started) / 1000));
            holdAnimation = requestAnimationFrame(tick);
        };
        loopTimer = setTimeout(restartAtStart, remaining * 1000);
        holdAnimation = requestAnimationFrame(tick);
        updateControls();
    };
    const playFromElapsed = (elapsed) => {
        const duration = generatedDuration();
        clearLoop();
        if (elapsed >= duration - 0.001) elapsed = 0;
        if (elapsed >= selectedDuration() - 0.001) return holdThenRestart(elapsed);
        seekToElapsed(elapsed);
        if (!info?.reverse) return video.play().catch(() => updateControls());
        video.pause();
        const started = performance.now();
        const initial = elapsed;
        const tick = (now) => {
            if (reverseAnimation === undefined) return;
            const current = initial + (now - started) / 1000;
            if (current >= selectedDuration() - 0.001) {
                reverseAnimation = undefined;
                return holdThenRestart(selectedDuration());
            }
            seekToElapsed(current);
            reverseAnimation = requestAnimationFrame(tick);
        };
        reverseAnimation = requestAnimationFrame(tick);
        updateControls();
    };

    const attachControls = () => {
        const buttonStyle = {
            width: "28px", height: "28px", padding: "0", flex: "0 0 28px",
            color: "var(--fg-color, #ddd)", background: "transparent", border: "0",
            borderRadius: "4px", font: "14px system-ui, sans-serif", cursor: "pointer",
        };
        controlsBar = document.createElement("div");
        controlsBar.dataset.mediaLoaderControls = "true";
        Object.assign(controlsBar.style, {
            position: "static", flex: "0 0 38px", minWidth: "0", boxSizing: "border-box",
            display: "flex", alignItems: "center", gap: "6px", padding: "5px 7px",
            background: "var(--comfy-input-bg, #1b1b1b)", borderTop: "1px solid var(--border-color, #444)",
            pointerEvents: "auto",
        });
        playButton = document.createElement("button");
        seekInput = document.createElement("input");
        timeLabel = document.createElement("span");
        muteButton = document.createElement("button");
        volumeInput = document.createElement("input");
        Object.assign(playButton.style, buttonStyle); Object.assign(muteButton.style, buttonStyle);
        Object.assign(seekInput, { type: "range", min: "0", max: "0", step: "0.01", value: "0" });
        Object.assign(seekInput.style, { flex: "1 1 auto", minWidth: "54px", accentColor: "var(--p-button-primary-background, #777)" });
        Object.assign(timeLabel.style, {
            flex: "0 0 auto", minWidth: "88px", textAlign: "center", whiteSpace: "nowrap",
            font: "11px system-ui, sans-serif", color: "var(--fg-color, #ddd)",
        });
        Object.assign(volumeInput, { type: "range", min: "0", max: "1", step: "0.05", value: "1" });
        Object.assign(volumeInput.style, { width: "52px", flex: "0 0 52px", accentColor: "var(--p-button-primary-background, #777)" });
        playButton.type = muteButton.type = "button";
        playButton.ariaLabel = "Play or pause preview";
        seekInput.ariaLabel = "Generated clip playback position";
        muteButton.ariaLabel = "Mute or unmute preview";
        volumeInput.ariaLabel = "Preview volume";
        for (const eventName of ["pointerdown", "mousedown", "click", "dblclick", "wheel"])
            controlsBar.addEventListener(eventName, (event) => event.stopPropagation());
        playButton.addEventListener("click", () => {
            if (!video.paused || loopTimer || reverseAnimation !== undefined) {
                clearLoop(); video.pause(); updateControls();
            } else playFromElapsed(Number(seekInput.value));
        });
        seekInput.addEventListener("pointerdown", () => {
            resumeAfterScrub = !video.paused || Boolean(loopTimer) || reverseAnimation !== undefined;
            scrubbing = true; clearLoop(); video.pause();
        });
        seekInput.addEventListener("input", () => {
            if (!scrubbing) {
                resumeAfterScrub = !video.paused || Boolean(loopTimer) || reverseAnimation !== undefined;
                scrubbing = true; clearLoop(); video.pause();
            }
            seekToElapsed(Number(seekInput.value));
        });
        seekInput.addEventListener("change", () => {
            const elapsed = Number(seekInput.value);
            scrubbing = false;
            if (resumeAfterScrub) playFromElapsed(elapsed); else updateControls();
            resumeAfterScrub = false;
        });
        muteButton.addEventListener("click", () => {
            video.muted = !video.muted;
            if (!video.muted && video.volume === 0) video.volume = 0.8;
            updateControls();
        });
        volumeInput.addEventListener("input", () => {
            video.volume = Number(volumeInput.value);
            video.muted = video.volume === 0;
        });
        controlsBar.append(playButton, seekInput, timeLabel, muteButton, volumeInput);
        previewContainer.append(controlsBar);
        updateControls(); updateTime(0);
    };

    const restart = () => {
        if (!loopTimer) holdThenRestart(selectedDuration());
    };
    const enforceRange = () => {
        const bounds = range();
        if (!bounds || video.paused || loopTimer || scrubbing || info?.reverse) return;
        if (video.currentTime < bounds.start - 0.001) video.currentTime = bounds.start;
        updateSourcePosition();
        if (video.currentTime >= bounds.end - 0.001) restart();
    };
    const monitorFrames = () => {
        enforceRange();
        if (video?.requestVideoFrameCallback) frameCallback = video.requestVideoFrameCallback(monitorFrames);
    };
    const loadFrameTimes = async (url) => {
        const token = /^\/media-loader\/preview\/([\w-]+)$/.exec(info.preview_url)?.[1];
        if (!token) return;
        try {
            const response = await fetch(`/media-loader/frame-times/${token}`);
            if (!response.ok) return;
            const { frame_times: times } = await response.json();
            if (video.src !== url || times?.length !== info?.source_count + 1) return;
            const sourceFrame = Math.min(info.source_count - 1, sourceFrameAt(pendingSourceTime ?? video.currentTime));
            frameTimes = times;
            timeline.setFrameTimes(times);
            if (!video.paused || loopTimer || reverseAnimation !== undefined) {
                playFromElapsed(Number(seekInput.value));
            } else {
                pendingSourceTime = (sourceTime(sourceFrame) + sourceTime(sourceFrame + 1)) / 2;
                if (video.readyState >= 1) seekSource();
            }
        } catch {
            // Playback can use the nominal FPS when exact presentation times are unavailable.
        }
    };
    const applyPreview = (autoplay = true) => {
        const wasVisible = previewVisible;
        previewVisible = Boolean(info?.preview_url);
        previewContainer.style.display = previewVisible ? "flex" : "none";
        if (previewVisible !== wasVisible) {
            node._widgetSlotsDirty = true;
            node.setDirtyCanvas?.(true, true);
        }
        requestAnimationFrame(() => node.setSize?.([
            Math.max(node.size[0], 360), Math.max(node.size[1], node.computeSize()[1]),
        ]));
        const wasPlaying = !video.paused || Boolean(loopTimer) || reverseAnimation !== undefined;
        const elapsed = Number(seekInput.value);
        clearLoop();
        if (!previewVisible) {
            pendingSourceTime = undefined;
            frameTimes = undefined;
            video.pause();
            if (video.hasAttribute("src")) {
                video.removeAttribute("src");
                video.load();
            }
            return;
        }
        const url = new URL(info.preview_url, window.location.href).href;
        const newSource = video.src !== url;
        if (newSource) {
            pendingSourceTime = undefined;
            frameTimes = undefined;
            aspect = (info.source_width / info.source_height) || 16 / 9;
            videoStage.style.aspectRatio = String(aspect);
            video.src = url;
            loadFrameTimes(url);
        }
        timeline.update(info);
        video.controls = false;
        video.loop = false;
        video.playbackRate = Math.min(16, Math.max(0.0625, info.output_fps / info.source_fps));
        if (info.reverse) video.muted = true;
        seekInput.max = String(generatedDuration());
        if (newSource) {
            seekToElapsed(0);
            if (autoplay) playFromElapsed(0);
        } else if (wasPlaying) {
            playFromElapsed(elapsed);
        } else {
            video.pause();
            updateSourcePosition();
        }
        updateControls();
    };

    video.addEventListener("timeupdate", enforceRange);
    video.addEventListener("ended", restart);
    video.addEventListener("play", updateControls);
    video.addEventListener("pause", updateControls);
    video.addEventListener("volumechange", updateControls);
    video.addEventListener("loadedmetadata", () => {
        if (!video.videoWidth || !video.videoHeight) return;
        if (pendingSourceTime !== undefined) seekSource();
        aspect = video.videoWidth / video.videoHeight;
        videoStage.style.aspectRatio = String(aspect);
        node._widgetSlotsDirty = true;
        node.setDirtyCanvas?.(true, true);
        const needed = node.computeSize()[1];
        if (node.size[1] < needed) node.setSize([node.size[0], needed]);
    });
    attachControls();
    timeline.element.style.flex = "0 0 auto";
    previewContainer.append(timeline.element);
    if (video.requestVideoFrameCallback) frameCallback = video.requestVideoFrameCallback(monitorFrames);

    const payload = () => ({
        source_mode: widget(node, "source_mode").value,
        video_file: String(widget(node, "video_file").value ?? ""),
        path: String(widget(node, "path").value ?? ""),
        first_frame: Number(widget(node, "first_frame").value),
        last_frame: Number(widget(node, "last_frame").value),
        output_fps: Number(widget(node, "output_fps").value),
        preset: widget(node, "preset").value,
        pad_multiple: widget(node, "pad_multiple").value,
        reverse: Boolean(widget(node, "reverse")?.value),
    });

    const probe = () => {
        clearTimeout(probeTimer);
        const current = ++requestNumber;
        const data = payload();
        const source = JSON.stringify([data.source_mode, data.source_mode === "upload" ? data.video_file : data.path]);
        if (source !== activeSource) {
            activeSource = source;
            info = undefined;
            applyPreview();
        }
        if (!info) renderMessage(node, "Inspecting source…");
        probeTimer = setTimeout(async () => {
            try {
                const request = async (params) => {
                    const response = await fetch("/media-loader/probe", {
                        method: "POST", headers: { "Content-Type": "application/json" },
                        body: JSON.stringify(params),
                    });
                    const result = await response.json();
                    return { ok: response.ok, result };
                };
                const { ok, result } = await request(data);
                if (current !== requestNumber) return;
                if (!ok) {
                    if (!info && /^((first|last)_frame)/.test(result.error)) {
                        const full = await request({ ...data, first_frame: 0, last_frame: -1 });
                        if (current !== requestNumber) return;
                        if (full.ok) {
                            info = full.result;
                            applyPreview(false);
                            throw new Error(`${result.error}. Set a new trim on the timeline.`);
                        }
                    }
                    throw new Error(result.error || "Probe request failed");
                }
                info = result;
                renderInfo(node, result);
                applyPreview();
            } catch (error) {
                if (current === requestNumber) renderMessage(node, `MEDIA INFO ERROR: ${error.message}`);
            }
        }, 150);
    };

    for (const name of ["source_mode", "video_file", "path", "output_fps", "pad_multiple", "reverse"]) {
        const input = widget(node, name);
        const callback = input.callback;
        input.callback = function (value, ...args) {
            const result = callback?.call(this, value, ...args);
            probe();
            return result;
        };
    }
    const onRemoved = node.onRemoved;
    node.onRemoved = function () {
        requestNumber++;
        info = undefined;
        clearTimeout(probeTimer); clearLoop();
        if (frameCallback && video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(frameCallback);
        video.pause();
        onRemoved?.apply(this, arguments);
    };
    return { probe, refresh: probe };
}

app.registerExtension({
    name: "media.MediaLoadVideoSequence",
    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== "MediaLoadVideoSequence") return;
        const onNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            onNodeCreated?.apply(this, arguments);
            ensureStatusWidget(this);
            installVideoUploadPicker(this);
            const commitRange = installFrameSnapping(this, () => this.__mediaLive?.probe());
            const live = installLiveMedia(this, commitRange);
            this.__mediaLive = live;
            live.probe();
        };
        const onConfigure = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function () {
            onConfigure?.apply(this, arguments);
            repairLegacyWidgetValues(this);
            requestAnimationFrame(() => this.__mediaLive?.refresh());
        };
        const onExecuted = nodeType.prototype.onExecuted;
        nodeType.prototype.onExecuted = function () {
            onExecuted?.apply(this, arguments);
            this.__mediaLive?.refresh();
        };
    },
});
