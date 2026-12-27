# Chronos

A market replay terminal. Replay real price history candle by candle, trade it with a simulated
account, then compare your result with buying and holding.

## The two modes

- **Practice** starts at a random weekday hour and hides the date. Every market is rescaled to 100 at
  the start, so the price does not give it away. You see 130 days of history before the start.
- **Replay** shows real dates and prices. You pick the bar where the replay starts and can scroll back
  through all the history. If the bar falls outside the range shared by all loaded markets, Replay
  moves to the nearest available start and shows the adjusted time. Choosing a new bar later clears
  the trades of that session.

In both modes:

- There are five markets: Bitcoin, Ethereum, Gold, S&P 500 and Nasdaq. They share one clock, so you can
  switch between them at any time.
- The chart shows 5m, 30m, 1h or 1d candles. The server only sends candles that are already revealed.
- A session has no fixed length. It goes on until you end it or the stored history runs out. You can
  leave it and resume it from the home page.

## Trading

- Each session starts with $10,000. You can go long or short with 1× to 50× leverage. You can hold
  several positions, but not a long and a short in the same market.
- Orders are market or limit. Take profit and stop loss can be set on the order, picked on the chart and
  changed later.
- Drag the position line or its ↕ label to preview and set a take profit or stop loss. The side of
  the current market price determines which exit you set. Drag an existing exit line to move it.
- If the price reaches a position's liquidation price, the position closes and its whole margin is lost.
- The defaults are 0.02% maker fee, 0.05% taker fee, 0.05% slippage and 25% tax on net profit. **Default
  Fees & Tax** on the home page changes them for new sessions, and each session can change its own.
  These defaults are kept per browser, and the desktop app keeps its own. If another program is using the
  app's usual port (27483), Chronos uses a fallback port with its own separate defaults. Changes there
  stay on that port. Your usual defaults return when Chronos can use port 27483 again.

## Chart and shortcuts

The drawing tools are trendline, ray, extended, horizontal and vertical lines, rectangle, Fibonacci
retracement, Gann box, path, and long and short position boxes. Drawings are saved with the session.

Hold `Ctrl`, or turn on the magnet button, to snap a point to the candle's high or low. Close to the
body it snaps to the open or close.

Open **Indicators** to plot scripts on the chart. The editor supports named series, `open`, `high`,
`low`, `close`, `sma(series, period)`, `ema(series, period)`, and `plot(series)`. Scripts use the
candles available at the current playback time. The editor saves the applied script locally. Apply
an empty script to remove the lines.

```python
fast = ema(close, 9)
plot(fast)
plot(sma(close, 20))
```

| Key | Action |
| --- | --- |
| `Space` | Play or pause |
| `→` | Step one candle |
| `V` | Cursor |
| `T` `H` `R` `F` `G` `P` | Trendline, horizontal line, rectangle, Fibonacci, Gann box, path |
| `L` `S` | Long or short position box |
| `Enter` or double-click | Finish a path |
| `Esc` | Cancel a drawing or clear the selection |
| `Delete` | Delete the selected drawing |
| `Ctrl+Z`, `Ctrl+Y` | Undo or redo a drawing |
| `F11` | Full screen (desktop app) |

Drag the price or time axis to scale it. Double-click an axis to reset it.

## After a session

Ending a session reveals the dates and real prices. It cannot be resumed after that. You get:

- your return before and after tax, largest drawdown, fees and equity curve
- the same figures for buying and holding the market you traded most
- a review of each trade that first shows the chart as it was when you entered

## Market data

Press **Download Market Data** on the home page the first time. It downloads 5-minute candles from 2018
to the last full month: five files, about 98 MB in total. Bitcoin and Ethereum come from Binance's public
archive, the other three from HistData. **Re-sync data** downloads all five again to add newer months.

The shared clock stops when the first loaded market runs out of history. HistData has gaps from
February through July 2023. Practice avoids starting in or just before that period. Replay keeps
the gaps and treats missing bars as closed trading hours.

The files and your sessions (`chronos.db`) are in `data/`, unless the environment variable
`CHRONOS_DATA` names another folder.

Sessions from the first version are kept in the database, in tables that start with `v1_`. The app does
not show them.

## Run it from this folder

You need [uv](https://docs.astral.sh/uv/) and Node 24 or newer. Build the interface the first time, and
again each time you update the code. The app shows the last build, so without this it stays old:

```
cd frontend
npm ci
npm run build
cd ..
```

Then install the packages, also after an update, and start the desktop app:

```
cd backend
uv sync
cd ../desktop
npm ci
npm start
```

Or use a browser instead. Start the server and open <http://127.0.0.1:8700>:

```
cd backend
uv run uvicorn chronos.app:app --port 8700
```

To work on the interface, leave that server running and use `npm run dev` in `frontend`.

## Install it as an app

Both packaging commands rebuild the interface before bundling it. On Windows, run these commands from the project root.

```
npm --prefix frontend ci
cd desktop
npm ci
npm run build:win
```

`desktop/dist` then has an installer and a portable `.exe`. Both include a copy of this computer's
`uv.exe`, so uv must be installed where you build them. On Linux run `npm run build:linux` instead,
which makes an `.AppImage` and a `.deb`.

On Ubuntu use the `.deb`. On recent versions the AppImage stops with `error loading libfuse.so.2` until you
install the FUSE 2 library: the package is `libfuse2t64` since Ubuntu 24.04 and `libfuse2` before that.

Installed Windows and Linux builds check GitHub for updates at startup. The Windows installer and
AppImage builds can download an update in the app and install it when you choose **Restart and
update**. The Debian package opens the GitHub downloads page when a new version is available.

You can share either `.exe`. The other Windows computer needs no Python and no uv, only internet the
first time Chronos starts: the bundled uv then installs the Python packages, and Python itself if there
is none. That can take a few minutes. Later starts work offline. On Linux it works the same, except that
[uv](https://docs.astral.sh/uv/) must already be installed.

An installed or portable copy keeps everything in its own folder, separate from `data/` here:

| | Windows | Linux |
| --- | --- | --- |
| Prices and sessions | `%APPDATA%\chronos-desktop\data` | `~/.config/chronos-desktop/data` |
| Python packages | `%APPDATA%\chronos-desktop\venv` | `~/.config/chronos-desktop/venv` |
| Python, if Chronos installed it | `%APPDATA%\chronos-desktop\python` | `~/.config/chronos-desktop/python` |

To move your data, close Chronos and copy the contents of one data folder into the other. This replaces
the sessions that were there. To share one folder instead, set `CHRONOS_DATA` to its full path and start
Chronos again. Keep the data folder outside the Python packages folder (`venv`), which Chronos may
rebuild during an update or repair. On Windows:

```
setx CHRONOS_DATA "C:\path\to\Chronos\data"
```

## Checks

```
cd backend
uv run pytest
uv run ruff check .
uv run ruff format --check .
```

```
cd frontend
npm test
npm run lint
npm run build
```

The desktop checks need the interface built and `uv sync` done. `npm run smoke` opens the real app a few
times with temporary data.

```
cd desktop
npm test
npm run smoke
```

`npm run icons` makes the app icons again from `desktop/assets/icon.svg`.

### Publish update files

Bump the desktop version before building a release. Attach `latest.yml` and the Windows installer
and its `.blockmap` to the matching GitHub release. Attach `latest-linux.yml`, the AppImage, and the
Debian package from the same Linux build. Keep the filenames referenced by the manifests and
publish all files together. Users on versions released before the updater was added need to
install an updater-enabled build once.

### Test with real history

After syncing the five markets, set `CHRONOS_TEST_MARKETS` to the absolute folder containing the
five `*_5m.parquet` files. The integration checks copy only those files into temporary folders and
create disposable sessions. Run these commands from the project root after building the interface.

```
uv run --directory backend pytest tests/test_real_markets.py
node --test desktop/test/market.test.mjs
```

The Electron check drives a visible window. Run it separately from the desktop smoke suite so
both tests can use the normal app port.

## Contributors

- **V3rsayk** — Creator & Product Direction
- **Claude** (Anthropic) — Implementation & Review
- **Antigravity** (Google) — Architecture, Implementation & Review
- **ChatGPT / Codex** (OpenAI) — Testing & Review
