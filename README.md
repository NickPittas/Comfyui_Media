# Comfyui_Media

ComfyUI custom nodes for loading media, previewing video, and saving video or image sequences.

## Nodes

| Node | Description |
| --- | --- |
| **Load Video/Sequence** | Loads MOV/MP4 video from an upload or local path, or EXR/PNG/TIF/TIFF image sequences from a local folder. Outputs an IMAGE batch, FPS, frame count, dimensions, and audio. |
| **Video Viewer/Saver** | Previews VIDEO or IMAGE batches, with optional reference media and audio. Saves MP4 H.264, WebM VP9, MOV ProRes, animated WebP/GIF, or PNG/EXR sequences. |

## Installation

Copy or clone this folder into `ComfyUI/custom_nodes/Comfyui_Media`, ensure FFmpeg and ffprobe are on `PATH` for video I/O, then restart ComfyUI.

## Temporal presets

The aligned presets use the smallest valid frame count at or above the requested length. The chosen output FPS stays unchanged.

| Preset | Frame-count rule |
| --- | --- |
| None | Keep the selected frame count. |
| WAN | Next count matching `4n + 1`. |
| LTX 2.3 | Next count matching `8n + 1`. |
| MiniMax H3 | Next count matching `17n + 5`, with a minimum of 5. Preserves the selected source OUT and pads with the last playback frame at the chosen FPS. For example, 125 frames produce 141. |
