# Tiled MCP Pro

AI-powered map creation with the Tiled Map Editor via the Model Context Protocol.

**105 tools** across **14 categories** (63 in `--lite` mode) for maps, layers, tiles, tilesets, objects, custom properties, Wang terrain placement, Smart Tiles auto-tiling, map rendering and export. Version 1.1.2 is verified on **Tiled 1.12.2** (Windows 11 and macOS); 1.1.1 was also verified on Linux (Ubuntu). Tiled 1.11 or later required.

- Website and guides: https://tiled-mcp-pro.abyo.net/
- Get the full package (extension + MCP server, $10 one-time): https://y1uda.itch.io/tiled-mcp-pro

## What is Tiled MCP Pro?

Tiled MCP Pro connects AI assistants such as Claude Code, Cursor and Claude Desktop to your running Tiled Map Editor. The AI can create maps, place tiles, paint terrain with matching edges, manage layers and tilesets, add objects and properties, render the map to check its own work, and export, all through natural language.

### Tool categories

| Category | Tools | In `--lite` |
|----------|------:|:-----------:|
| Map | 14 | yes |
| Layer | 9 | yes |
| Tile | 8 | yes |
| Tileset | 10 | yes |
| Object | 6 | yes |
| Property | 7 | yes |
| Editor | 9 | yes |
| Terrain | 7 | |
| Project / files | 8 | |
| Image | 7 | |
| Export | 7 | |
| Analysis | 5 | |
| Smart Tiles | 6 | |
| Wang placement | 2 | |
| **Total** | **105** | **63** |

## Architecture

```
AI client (Claude Code, Cursor, ...)
    ↕ stdio / MCP
Node.js MCP server (paid package)
    ↕ loopback HTTP long-poll (127.0.0.1, ports 6520-6524)
Tiled JavaScript extension (this repo: extension/tiled_mcp_pro.js)
    ↕ Tiled scripting API
Tiled Map Editor
```

The server rejects browser-origin and non-loopback requests and sends nothing to the internet.

## This repository

This repository contains only the Tiled extension (`extension/tiled_mcp_pro.js`). It does nothing on its own: it needs the MCP server, which is in the full package.

To install the extension by hand, copy `tiled_mcp_pro.js` (only that file) into a folder under Tiled's extensions directory and restart Tiled:

- **Windows**: `%LOCALAPPDATA%\Tiled\extensions\tiled-mcp-pro\`
- **macOS**: `~/Library/Preferences/Tiled/extensions/tiled-mcp-pro/`
- **Linux** (1.1.2 untested): `~/.config/tiled/extensions/tiled-mcp-pro/`

Tiled shows its extensions folder in *Edit > Preferences > Plugins*.

Update the extension and the server together. See [CHANGELOG.md](CHANGELOG.md).

## Full version (extension + server)

**https://y1uda.itch.io/tiled-mcp-pro**: $10 one-time, free updates. It includes the MCP server, install scripts and the setup guide.

It is also on [BOOTH](https://abyo-software.booth.pm/items/9326309) (¥1,500).

## Related projects

- [Godot MCP Pro](https://godot-mcp.abyo.net/): AI control for Godot 4
- [Aseprite MCP Pro](https://aseprite-mcp.abyo.net/): AI control for Aseprite
- [MCP Pro for Painter](https://painter-mcp.abyo.net/): AI control for Substance 3D Painter
- [MCP Pro for Designer](https://designer-mcp.abyo.net/): AI control for Substance 3D Designer

Tiled is free and open-source software by Thorbjørn Lindeijer and contributors. Tiled MCP Pro is an independent tool and is not affiliated with the Tiled project.

## License

MIT (this extension repository)
