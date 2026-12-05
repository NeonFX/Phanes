# PHANES Motion Studio Pro

Status as of 2026-11-21. Nothing is committed yet; that needs your go-ahead. **No person has judged the look of any demo.** Each claim below says what kind of evidence it rests on:

| Tag | Meaning |
|---|---|
| **impl.** | The code exists. |
| **test.** | An automated check covers it (`npm run motion-studio:verify`, included in `npm run check`). |
| **rend.** | Verified in rendered frames: a still from the preview, a `look`, or a frame from the exported MP4. |
| **agent** | A real MCP agent used it over stdio, from a high-level brief. |
| **human** | A person validated it. **No item has this tag yet.** |

---

## 1. Goal and scope
The goal is to turn the editor into a 2D / 2.5D / 3D motion and compositing tool on the **canonical timeline**. That means no second editor and no second engine.

A *motion scene* is an ordinary timeline clip (`type: "motion"`) holding a layer graph. It has:
- IDs and revisions, with undo and redo;
- an audit trail of who made each change (UI or MCP);
- one renderer that serves both the preview and the export.

The existing `creative_composition` stays the path for fully custom scenes (shaders, GLB). A motion scene can pull one in as a video node.

## 2. Short audit, before this work
| Area | Before | Gap |
|---|---|---|
| Graphics on the timeline | Fixed `graphics_add` components; rendered `creative_composition`s (opaque video) | You could not edit a layer after it was created. No hierarchy. |
| Keyframes | Per-clip properties (`core/motion.js`) | No easing per node, no graph editor. |
| 3D / 2.5D | GLB only inside `creative_composition` (rendered, not editable) | No camera or lights on the timeline. |
| VFX | Frame-level bloom/blur in `opticalFx` | Bloom ignored transparent layers; no motion blur on graphics. |
| Preview manipulation | Clip transform (box) only | You could not select a layer inside a graphic. |
| MCP | Create components; render compositions | No *look → inspect → edit* loop over editable layers. |

## 3. Architecture (what was added)
```
timeline clip {type:"motion", graph:{nodes[], camera, lights, params}}
        │  addMotion / editMotion / setMotionGraph  (timelineEngine.applyOperations → revision, undo, audit)
        ▼
core/motion-graph.js       pure model: normalizing, props + keyframes + behaviors, layout, text, camera, ops, summarize, soundCues
core/motion-render.js      Canvas2D: shapes, text by unit, masks, mattes, blend, effects, bloom/halation per layer, 2.5D projection
core/motion-components.js  8 parametric components → plain nodes (nothing locked)
core/compositor.js         motion clip = layer of the existing compositor (transform, opacity, depth passes, motion blur)
```
The same UMD files run in the browser (`/core/*.js`) and in Node (`@napi-rs/canvas`). Preview and export render the same pixels; see §17. **impl. test. rend.**

## 4. Layer model
**impl. test. rend. agent**
- **Node types (13):** group, null, rect, ellipse, polygon, star, line, path (SVG `d` or points), text, image, video (a project media file or a `{composition}`), particles, rays.
- **Hierarchy:** `parent` / `children`, flat in storage. Transform and opacity inherit. The anchor is the pivot.
- **Limits:** 400 nodes, depth 12, 240 keys per property.
- **Group layout:** `layout` {column | row | grid, gap, justify}. Children are stacked by their *measured* size.
  - Text sizes come from the real font; groups without w/h are measured in their rest pose.
  - Added after demo B's agent reported it: groups had needed manual w/h.

## 5. Masks, mattes and blending
**impl. rend. agent**
- `mask` {shape, x, y, w, h, radius, feather, invert}.
- Track matte: `matte {source, mode alpha | luma | inverted}`.
- 17 blend modes.
- `backdrop {blur}` for glass. Seen in the *floating-card* and *lower-third* components.

## 6. Keyframes and easing
**impl. test. rend. agent**
- `keyframes {prop: [{t, v, ease}]}` on any numeric or color property, plus `fx.<i>.<param>`.
- Easings: linear, hold, the families sine through bounce, `back-out(s)`, `spring(b)`, `cubic-bezier`, `steps(n)`.
- Behaviors: enter, exit, pulse, spin, oscillate, wiggle, orbit, path, follow, track, counter, draw, typewriter.
- Evaluation is deterministic; it is checked by hashing two evaluations of each of the 8 components at 4 instants. **test.**

## 7. Motion Graph editor
**impl. rend.**
- The **Curves** inspector section draws the selected property's curve, with the playhead marked.
- Keys can be dragged; time snaps to frames.
- Each segment has its own easing, and keys can be deleted.
- At 1366×768 and 1920×1080 the curves panel fits without page overflow (`.qa/motion-studio/ui/shots/curves-*.png`).
- **Limit:** it shows one property at a time, without bezier tangent handles. A segment's easing comes from the list of presets.

## 8. Motion paths
**impl.**
- The `path` behavior follows an SVG path, with orientation.
- `follow` and `track` follow another node, with a delay.
- `trimStart` / `trimEnd` draw a path progressively (used by *process-flow*).
- **Not done:** editing the path directly in the preview.

## 9. Typography
**impl. test. rend. agent**
- Bundled fonts: Inter, EB Garamond and JetBrains Mono, with weight, tracking, `case` and `lineHeight`.
- `maxWidth` gives **balanced wrapping**: it finds the smallest width that keeps the same number of lines, which avoids widows. `wrap: "greedy"` turns this off.
  - Measured balance: 0.86 against 0.35 for greedy wrapping. **test.**
- Text animators:
  - Units: char, word or line.
  - Modes: in, out, highlight.
  - Order: forward, reverse, center, edges or random, with stagger.
  - Line clipping is available.
- Text can be bound to parameters (`{"$p": "title"}`, `{{name}}`). Editing a parameter rebalances the wrap. **rend.**

## 10. 2.5D and 3D
**impl. rend. agent**
- Camera:
  - Position: x, y, z.
  - Target and zoom.
  - Focus, aperture and DOF.
  - Behaviors: orbit, dolly, truck, crane, pedestal, zoom, handheld.
- Lights: ambient, directional, point. Material: `{lit, roughness}`.
- Planes with rotationX/Y are projected per pixel in the export, and the preview uses the same warp.
- **GLB** goes through the existing engine: build a `creative_composition` and bring it in as a `{type: "video", composition: id}` node. There is no second engine.

## 11. Subject depth
**impl. test. rend.**
- A node with `depth < 0` renders *behind* the cut-out subject (`clip.subject`, from `presenter_depth`).
- The compositor splits the motion clip into a behind pass and a front pass.
- Test: red behind the subject, green in front, verified by pixel.

## 12. VFX
**impl. test. rend.**
- **Bloom and halation per layer, with correct alpha.** The highlight is extracted with `alpha = excess`, then two blurred passes are added with `lighter`. This works on transparent layers, where the old frame-level bloom saw nothing.
  - Test: near the edge, red goes from 0 to 12; the far corner stays at 0.
- **Motion blur on motion clips.** It measures how far the *inner* layers travel during the shutter (`worldBoxes` at ±shutter/2), counting text animators too.
  - The sample count scales with that travel. A still frame takes no samples and is bit-identical to rendering without blur. **test.**
  - Cost: about 440 ms against 41 ms per frame at 1280 when there is motion.
- Other effects:
  - Filters: blur, color.
  - Composite: glow, shadow, directional blur.
  - Pixel: gradient-map, displace, glitch, posterize.
  - Optical: chromatic aberration, grain, light leak, lens distortion, CRT, vignette.
  - Up to 12 per node, with keyframes.

## 13. Parametric components (8)
**impl. test. rend.** Components marked ✔ were also used in a demo.

| id | Use | Demo |
|---|---|---|
| kinetic-headline | Label, title by word (rise, blur, type or cascade), drawn rule; column layout | A ✔ |
| lower-third | Glass plate revealed by a mask, accent bar, name and role | A ✔ |
| floating-card | Glass card in perspective with backdrop blur | UI QA |
| process-flow | Numbered steps, drawn rings, arrows, pulse | — |
| stat-counter | Counter synced to a ring; `value`, `prefix`, `suffix` and `decimals` at creation; value and caption stacked by layout | A ✔ |
| concept-map | Center node and items, dashed links, drift | — |
| ui-spotlight | Highlight on an interface region | — |
| card-wall-3d | Wall of cards in depth with a camera move | C (see §20) |

The catalog is deliberately small. A component becomes plain nodes, and `energy` (0.4–2) scales timing and amplitude. Every one builds and evaluates deterministically. **test.**

## 14. Motion Studio UI
**impl. rend.**

**Preview**
- Clicking a motion scene selects a layer. Double-click drills into the hierarchy.
- The overlay shows the projected quad (perspective is honored), corner handles, a rotation handle with its stem, and the pivot.
- Interactions:
  - Drag to move, in parent space.
  - Scale and rotate around the pivot, with a 15° snap.
  - Esc clears the selection.
- When a property already has keys, changing it keys it automatically.

**Inspector, section by section**
- *Layers*:
  - Tree with folding, type icon, ◆ for animated layers and a visibility eye.
  - Bar: add text or shape, group, duplicate, reorder, delete, insert a component.
- *Layer*: text, X/Y, scale, rotation, opacity, size, tracking, font, weight, color, w/h, radius, fill and stroke, trim, blur, blend, collapsible *3D space*. Every field can be keyed.
- *Parameters*: shown when the scene is a component.
- *Curves*.

**Library**
- The *Motion* tab has *Editable scenes*: framed thumbnails rendered by the motion renderer itself.
- Drag a scene onto the timeline, or click to insert it.

**Viewports**
- Headless captures at 1920×1080 and 1366×768 show no page overflow and 9 cards (`.qa/motion-studio/ui/shots`, `report.json`).
- Fixed during review:
  - Layer actions moved from the header to the bar.
  - X/Y lost their unit so they fit at 1366.
  - Gallery thumbnails were reframed.
- **Not validated by a person:** how comfortable it is to use by hand day to day.

## 15. MCP control: `motion_scene`
**impl. test. agent**
- Actions: `capabilities`, `components`, `create`, `get`, `edit` (ops ≤ 200), `set-graph`, `look`, `inspect`, `undo`, `redo`.
- Edit ops: add, update, remove, duplicate, group, ungroup, reorder, reparent, keys, ease, anim, shift, camera, lights, params, settings, instantiate.
- `dryRun` validates without saving, and `expectedRevision` provides concurrency control.
- `look` renders real frames of the whole project. `times` are local to each scene; out-of-range times are ignored per scene. Labels read `local (@project)`.
- `inspect` reports small text, text outside the safe area, overlapping text and off-frame content. Text still hidden by animators no longer counts.
- Scopes: read for `look` / `inspect` / `get`; edit for the rest. A read-only scope is refused. **test.**
- Guidance lives in TIER_S_GUIDE §12. SERVER_INSTRUCTIONS stays at 4460 characters, under the 4500 limit.

## 16. Integration with the timeline and sound
**impl. test. rend.**
- Every change goes through `applyOperations`:
  - A UI drag became revision 4, "Mover camada", by `web-ui`.
  - MCP undo and redo use the timeline history.
- `soundCues(graph)`: reveals, the title reveal and the end of a counter become **events in `sound_design`** (source `graphic`).
  - In demo A they placed 2 restrained SFX in cinematic mode.
- QA: motion-scene beats now count as visual events in the pacing check. Demo B's agent had reported a false `VISUAL_PACING_GAP`.

## 17. Preview / export parity (measured)
`node scripts/verify/verify-motion-studio.js --parity <demo>` does the following:
1. Starts the editor on the demo's own storage.
2. Opens the project in real Edge at high preview quality.
3. Captures the canvas at instants inside each motion scene.
4. Compares each capture against the displayed MP4 frame using SSIM (640×360, grayscale).

| Demo | SSIM per instant | Min |
|---|---|---|
| A (footage + 3 scenes) | 0.958, 0.963, 0.974, 0.968, 0.898, 0.898 | 0.898 |
| B (procedural) | 0.988, 0.987 | 0.987 |
| C (2.5D, DOF, re-exported after the tracking fix) | 0.969, 0.965 | 0.965 |

**Reading the numbers.**
- The lowest values in A come from the dark, grainy shot (mixkit 41161). The preview canvas is 782 px wide, decoded from a proxy. In that frame the graphic region diverges just as much as a footage-only region: 0.875 against 0.891.
- **Negative control:** preview against an export frame ~1 s away gives 0.62–0.76. That is why the threshold is 0.85: it catches wrong timing, position or layer, and tolerates footage noise. **test. rend.**

## 18. Demo A: editorial with footage
**rend. (built by me, Claude, through the same stdio MCP client the subagents used)** · 10 s.
- Folder: `.qa/motion-studio/demo-a/`, with `demo-a-final.mp4` and the contact sheet `sheet.jpg`.
- Every call is logged: `steps/`, `results/`, `mcp-calls.jsonl`.

**Content**
- Three licensed Mixkit night-city shots: 40736, 41154, 41161.
- Scenes:
  - *Manchete*: kinetic-headline, blur variant, "A cidade acorda à noite".
  - *Local*: lower-third.
  - *Dado*: stat-counter "2,4 mi / acordados depois da meia-noite".
- Sound: `sound_design` in cinematic mode with the `bed-cinematic` music bed, placing SFX from motion cues.

**What `look` / `inspect` caught**
- Shot 49878 is **vertical**: it came out pillarboxed, so I swapped it.
- The counter's caption overlapped the number (TEXT_OVERLAP 33%). I fixed this generally in the component with a column layout.
- `look` repeated frames outside a scene's range. I fixed this in the tool.

**Product bugs found and not fixed** (outside motion scope; see §24)
- `timeline_add_media` accepted media that had not been imported.
- `sound_design apply` took 183 s.

## 19. Demo B: explainer, by a real MCP agent
**agent rend.** · 9 s.
- Folder: `.qa/motion-studio/demo-b/`, with `demo-b-final.mp4`, `notes.md`, `sheet.jpg` and 10 step files.
- Brief: "Three steps to a cleaner edit: cut the silences → tighten the rhythm → add one strong title", calm and premium.

**What the agent built**
- A hand-written graph of 45 nodes.
- A serif title with staggered words.
- A row of 3 cards whose icons show each idea: a gap that closes, bars that even out, a title bar that draws itself.
- A dimming of steps 1–2 to put the focus on step 3.
- A closing "A cleaner edit.".
- Two revision rounds after `look` / `inspect`; `inspect` ended with 0 issues.

**Sound, curated by the agent**
- A calm music bed, a whoosh, three taps, a glass tap and a chime.
- Export QA: −16.0 LUFS, −4.3 dBTP, no black or silent intervals.

**Friction the agent reported** (fixed items are marked)
- ✔ The `anim` op wiped animations silently.
- ✔ False TEXT_OVERLAP on text hidden by animators.
- ✔ Layout was undocumented and needed manual w/h.
- ✔ The `look` cap at 1280 was not reported.
- ✔ False VISUAL_PACING_GAP.
- ✗ The sound plan is slow (160 s) and too "ad-like" for a calm piece.
- ✗ No loudness path for music-only pieces (`audio_balance` → NO_VOICE).

## 20. Demo C: 3D / procedural, by a real MCP agent
**agent rend.** · 9 s.
- Folder: `.qa/motion-studio/demo-c/`, with `demo-c-final.mp4`, `notes.md`, `sheet.jpg` and 15 step files. Step 15 is mine: it removes the workaround after the fix and re-exports.
- The agent generated the graph JSON with small scripts in `src/`, but every change still went over MCP.
- Brief: title reveal "AURORA" in depth, controlled.

**What the agent built**
- One scene of 32 nodes, authored from scratch, because none of the components fit.
- Contents, back to front:
  - Two aurora washes and light rays.
  - Three particle layers at different z.
  - Six glass cards between z 900 and −4300; the camera passes the two nearest.
  - A glow behind the title.
  - The lockup.
- Camera:
  - An eased dolly from z −5600 to −2667, with roll that settles to zero.
  - Depth of field racks from the cards to the title between 2.4 and 3.9 s.
- Title and finish:
  - "AURORA" in EB Garamond, revealed char by char from the center with blur; tracking tightens and a light bloom is added.
  - A teal rule, then the tagline word by word.
- Sound, placed by hand: music bed, whoosh, riser, sub-drop, chime.
- Export QA: −15.6 LUFS, −3.1 dBTP.

**Friction and outcome** (✔ fixed, ✗ open)
- ✔ The `camera` op ignored `props` silently. It now accepts props and behaviors, rejects an empty op, and reports what changed and when `focusNode` overrides `focus`.
- ✔ `tracking` added space after the last letter, so centered text was off-center. The measurement now discounts it. The agent's x-keyframe workaround was removed and the demo re-exported.
- ✔ OFF_FRAME repeated for every child of a group that was already outside the frame.
- ✔ `camera.keyframes` replacing everything was undocumented; it is now documented as replace, with `keys` as merge.
- ✗ **Export took 368–480 s for 9 s.** Per-pixel 2.5D projection plus DOF on several planes and particle layers. This is the biggest open performance problem.
- ✗ `emitter.depth` on particles is only a size variation, not 3D; real parallax needs layers at different z.
- ✗ A radial fill on a wide ellipse leaves a hard rim.
- ✗ `soundCues` does not see camera moves, so the sound plan and QA do not "feel" a continuous camera.
- ✗ `sound_design` has no help action.
- ✗ Loudness on music-only pieces: the first export came out at −23.6 LUFS, and neither the audit nor QA flagged it.

## 21. Benchmark analysis (concepts, not copies)
| Reference concept | AE | Fusion | Resolve (Fusion page) | PHANES now |
|---|---|---|---|---|
| Layers with parenting and a pivot | Yes | Nodes + Transform | Nodes | Yes (graph with parent/children) |
| Masks, mattes, blending | Yes | Yes | Yes | Yes (mask with feather, matte alpha/luma, 17 modes) |
| Graph editor | Values and speed, with bezier tangents | Spline editor | Spline | Value curve per property, easing per segment; **no tangents** |
| Text animators by unit | Yes (range selectors) | Follower | Follower | Yes (char/word/line, ordering, stagger) |
| 2.5D camera, lights, DOF | Yes | Real 3D | Real 3D | 2.5D projection + DOF; real 3D only through a GLB composition |
| Motion blur | Per layer, by shutter | Per tool | Per tool | Per motion clip, by measured travel |
| Templates | MOGRT | Macros | Macros | 8 components → plain nodes |
| Agent automation | Limited scripting | Python/Lua | Python/Lua | **Full MCP with a look/inspect loop** |

**Where PHANES is ahead:** an agent can build, look, inspect and fix inside the same timeline, with undo and an audit trail.

**Where it is clearly behind:**
- Bezier tangents.
- Path editing in the viewer.
- Tracking linked to nodes (only the `track` behavior exists).
- Expressions.
- Real 3D: extrusion, shaders on layers.
- Cached RAM preview.
- Depth of tooling: rotoscoping, paint.

## 22. Performance
| Measurement | Value |
|---|---|
| `look`, 6 frames, procedural scene | 76 ms (rend.) |
| `look`, 4–9 frames over footage | 11–20 s, first decode of the footage included |
| Motion-blur frame at 1280 | 440 ms moving, 41 ms still (no sampling) |
| 10 s export, 1080p, NVENC | 16 s (demo A) |
| 9 s export, 2.5D with DOF and 6 projected planes | **368–480 s (demo C): open problem** |
| `sound_design apply` | 183 s, **a problem; not motion code** |

## 23. Before and after
| | Before | After |
|---|---|---|
| Editing a graphic after creating it | Recreate it from scratch | Layer by layer, in the UI or over MCP, with undo |
| Choosing a layer in the preview | Only the whole clip | Click or double-click, with handles in perspective |
| Text behind the person | Not possible on the timeline | `depth < 0` together with presenter_depth |
| Bloom on a graphic over footage | Disappeared on transparency | Halo with correct alpha |
| Agent checking its own work | Rendering, then guessing | `look`, `inspect` and `dryRun` before saving |

## 24. Known issues and limits
- **Open, outside motion scope (found by the demos):**
  - `timeline_add_media` accepts media that was never imported and lets clips overlap at the same start time.
  - `sound_design plan` / `apply` take 160–183 s on 9–10 s timelines.
  - `audio_balance` gives NO_VOICE on pieces without voice.
  - `sound_library_place` ignores `level` when there is no voice.
- **Motion:**
  - Exporting dense 2.5D scenes (DOF plus projected planes) is slow: ~480 s for 9 s.
  - `soundCues` ignores camera moves.
  - Particle depth is not 3D.
  - No bezier tangents and no path editing in the viewer.
  - The Curves view shows one property at a time.
  - Real 3D only through `creative_composition`.
  - The inspect heuristic for `out` animators is approximate.
- **Not validated by a person:**
  - The look of the three demos.
  - How the motion feels in playback (easing, rhythm).
  - The sound mix.
  - Comfort of manual use in the UI.

## 25. How to verify
```
npm run motion-studio:verify                                        # 13 checks, ~8 s
node scripts/verify/verify-motion-studio.js --parity .qa/motion-studio/demo-a
PROOF_OUT=.qa/motion-studio/demo-b node scripts/tools/autodirector-proof.js tools motion_scene
npm run check                                                       # includes the verifier
```
UI captures: `node .qa/motion-studio/ui/capture-ui.js <pid>`. This needs the QA server `phanes-motion-studio-qa` (port 4212, isolated storage in `.qa/motion-studio/ui`).
