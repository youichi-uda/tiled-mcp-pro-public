# Changelog

All notable changes to Tiled MCP Pro are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.2] - 2026-12-24

Both the server and the extension change. Answers now carry `warnings` when a call worked
but something needs attention.

### Fixed
- Changing a custom property without `type` keeps its type (float, color, file, object, bool,
  enum, inherited class members). Values that do not fit a given type are refused.
- `save_map` and `close_map` name external tilesets with unsaved changes; `save_tilesets: true`
  saves them too. Changes to embedded tilesets count as unsaved changes of the map.
- Terrain placed step by step stays joined to what is already there, and edge sets (fences,
  roads) get tiles of the requested terrain.
- Fill, clear and terrain tools count only tiles inside the map and refuse areas outside it.
- Infinite maps: clear, statistics, flood fill and terrain tools see all tiles, not only the
  start size.
- `place_wang_terrain` leaves neighbours alone that already fit, so variants and flipped tiles stay.
- `create_map` with `overwrite` replaces an open copy of the map as well.
- An open file is recognised through symbolic links and, on Windows, junctions and `subst` drives,
  so its unsaved changes are not written over.
- `auto_map` refuses an incomplete region instead of changing the whole map.
- `validate_map` and `open_map` report missing images and tilesets.
- `open_map` and `save_map` say when custom types (enums, classes) are lost because the project
  that defines them is not open.
- `add_object` with `polygon` or `text` but no `shape` creates that shape; `add_objects_batch`
  accepts `text_color`.
- Layer comparison, statistics and patterns tell tiles of different tilesets apart.
- An answer above the 10 MB limit of MCP clients is an error instead of a lost connection.

### Added
- Arguments a tool does not have are named in the answer.
- `undo_map`, `redo_map` and `auto_map` say whether the map changed; `resize_map` and
  `remove_layer` say what was removed; `set_layer_property` returns the stored value.
- Layers inside groups can be addressed as `Group/Layer`.

### Known limitations
- To keep a number an int or a float, the extension lets Tiled write a temporary copy of the
  map or tileset. Without a writable temporary folder with enough space, or when the property
  name contains control characters, a change without `type` is refused and nothing is changed.
  Pass `type` then.
- Windows: a file opened through a junction or `subst` drive is recognised only when its folder
  is writable, and a path in other upper or lower case only when its folder can be listed.
  Otherwise the tools treat it as a file that is not open, so unsaved changes in it are not protected.
- Setting thousands of properties in one call takes long, because Tiled does (5,000 on one map: about 13 s).
- Not tested with Tiled 1.11 or on Linux.

### 分かっている限界
- 数の値が整数か小数かを保つため、拡張は Tiled に地図やタイルセットの一時的な写しを書かせます。
  書き込めて空きのある一時フォルダーが無い時と、プロパティの名前に制御文字がある時は、`type` の無い変更を断り、
  何も変えません。その時は `type` を渡してください。
- Windows: ジャンクションや `subst` のドライブから開いたファイルは、そのフォルダーに書き込める時だけ見分けられます。
  大文字と小文字が違うパスは、フォルダーの一覧を読める時だけ見分けられます。見分けられない時は、開いていない
  ファイルとして扱うので、保存していない変更は守られません。
- 1 回で何千ものプロパティを設定すると、Tiled の側で時間がかかります（1 つの地図に 5,000 個で約 13 秒）。
- Tiled 1.11 と Linux では試していません。

## [1.1.1] - 2026-12-09

Server-only fix, verified on Windows 11 and macOS. The extension changes only its
version number; replacing the `server/` folder is enough, installing the new
`tiled_mcp_pro.js` as well keeps *MCP: Show Status* in step.

### Fixed
- The first tool call no longer fails with "Tiled did not connect to port 6520 within
  8000ms" when Tiled was started after the MCP server and is still starting up. While a
  Tiled process is running (checked when the call arrives and again at the 8 s mark), the
  call waits up to 60 s for the extension to connect and then runs. With no Tiled process
  it still fails after 8 s. If a running Tiled never connects, the error now says so and
  points to *MCP: Reconnect*.

### Added
- Unit tests for the connect wait (`cd mcp/server && npm test`, no Tiled needed).

### Security
- Dependency: cross-spawn in the bundled package-lock.json moves from 7.0.x to 7.1.2 (fixes command-injection advisories on Windows, reached through the MCP SDK).

## [1.1.0] - 2026-11-28

First public release. **105 tools** (63 in `--lite` mode), live-tested against
**Tiled 1.12.2 on Windows 11**: an automated suite drives every tool over MCP
(198 steps, all passing). macOS and Linux are untested.

Requires Tiled 1.11 or later (was documented as 1.10) and Node.js 18 or later.
Install both the new extension and the new server; the extension no longer needs
`curl` on the PATH.

### Added
- `add_objects_batch` tool (several objects in one undo step).
- `render_map_to_image`: `scale` and `return_image` (the PNG comes back as image
  content so the AI can check its work).
- `create_map`: `file_path` (writes the map and opens it, so `save_map` works),
  `overwrite`, `layer_name`.
- Layers can be created inside group layers (`parent`); `above` for image and group layers.
- Custom property types: `type` on `set_property` / `set_map_property`, `types` on
  `set_properties_batch` (int, float, bool, color, file, object reference);
  `tileset:<name>` targets.
- Tiled 1.12 features: capsule objects, oblique orientation.
- `auto_map`: `rules_file`; `resize_map`: `remove_objects`; `set_tiles_batch`: default
  `tileset`, `tile_id: -1` erases; `add_object`: `text_color`, `properties`;
  `copy_image_region` / `export_as_image`: `scale`; `trigger_action`: `list`.
- `--version` / `--help` flags, `TILED_MCP_TIMEOUT_MS`, `TILED_MCP_PORT` binds exactly that port.
- `INSTALL.md` (Windows / macOS / Linux), extension install scripts
  (`scripts/install-extension.ps1`, `scripts/install-extension.sh`).
- Live test suite: `tests/live/smoke.mjs`, `tests/live/transport.mjs`.

### Changed
- **New transport.** The extension long-polls the server with XMLHttpRequest instead of
  running `curl` (and a `node` timer process) every 500 ms. Commands arrive within a few
  milliseconds, Tiled no longer keeps a CPU core busy, and results of any size work (large
  results used to exceed the Windows command-line limit). The extension serves every server
  on ports 6520-6524, so several AI clients can use one Tiled.
- Tool calls wait up to 8 s for Tiled to (re)connect instead of failing at once.
- Results report names instead of enum numbers (orientation, render order, object shapes,
  terrain set types) and include `fileName`, `modified`, `isCollection` where useful.
- `get_tileset_info` lists only tiles that carry data instead of every tile of the atlas.
- `trigger_action` refuses actions that open a modal dialog unless `allow_dialog` is set.
- `set_pixels` / `fill_image_rect` overwrite the source when no `output_path` is given.
- Errors list the available layers, tilesets or terrain sets.
- MCP SDK `^1.32.2` (stays below 2.0), zod 4; `npm audit` reports no vulnerabilities.

### Fixed
- Terrain colors: names were always empty and `add_terrain_color` / `remove_terrain_color`
  failed (Tiled has no `colorAt` / `addWangColor` / `removeWangColorAt`); placing Wang
  terrain by color name therefore could not work. Any color can now be removed (tile
  assignments are remapped).
- `get_properties` / `get_map_properties` always returned no properties; object-reference
  properties hung the response.
- `write_file` never wrote the file.
- Errors raised inside an edit were reported as success (Tiled's `macro()` swallows them).
- `set_pixels`, `fill_image_rect` and `generate_tileset_image` grid lines drew the wrong
  color; indexed PNGs could not be edited.
- `auto_map` with a region crashed (undefined `region`).
- `export_as_image` opened a dialog; `save_map` on an untitled map opened "Save As".
- `save_map` with `file_path`, `export_*` and `export_tileset` ignored write errors.
- `get_current_tool`, `get_selected_objects`, `get_selected_area` and `reload_extension`
  used APIs that do not exist.
- `add_tileset` with `file_path` left the tileset tab active, breaking the next map command.
- `resize_map` without offset did not resize layers; `remove_layer` / `reorder_layer`
  failed for layers inside groups.
- `flood_fill` treated equal tile IDs from different tilesets as the same tile.
- Out-of-range tile IDs and coordinates now give clear errors instead of Tiled's
  localized message or silent no-ops.
- Paths are compared regardless of slash style and (on Windows) case.

### Security
- The local HTTP port only accepts requests without a browser `Origin` header, with a
  loopback `Host` and JSON bodies, so web pages cannot drive Tiled through it.
- The `/command` debug endpoint is disabled unless `TILED_MCP_TEST_ENDPOINT=1`.

### Removed
- The outdated multi-file extension sources (`tiled_mcp.mjs`, `command_router.mjs`,
  `commands/`); `tiled_mcp_pro.js` is the single extension file.
- The `MCP: Check for Commands` menu action (polling is automatic); Ctrl+Shift+M now
  reconnects.

## [1.0.0] - 2026-03-31

### Added

- Initial version (not released publicly)
- Map, layer, tile, tileset, object, property, terrain, editor, project, image, export and
  analysis tools; Smart Tiles autotiling and Wang terrain placement
- HTTP communication between the MCP server and the Tiled extension
