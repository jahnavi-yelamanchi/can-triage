# can-triage

Drop a `candump` log and find out **which CAN node misbehaved and whether the sender or the logger is to blame**. It runs in the browser, so logs stay on your machine.

**Try it: https://jahnavi-yelamanchi.github.io/can-triage/**: click **Open** on an example. To try the upload, download [demo.log](examples/demo.log) + [demo.dbc](examples/demo.dbc) (robot arm, 8 faults) or [healthy.log](examples/healthy.log) and drop them on the page.

![can-triage demo](docs/demo.gif)

## The problem

During bring-up, a stream goes quiet for 120 ms and you can't tell why. The joint firmware might have stalled. The logger might have dropped frames. The node might have browned out. Getting an answer usually means writing a one-off Python script against the log.

can-triage reads each stream's timing together with its **rolling counter**:

| Timing | Counter across the gap | Verdict |
|---|---|---|
| gap | skips by the number of missing frames | **Frames lost**: sent but never logged (logger overrun, TX queue drop) |
| gap | +1 | **Sender stalled**: nothing sent (task overrun, blocking call) |
| gap | restarts at 0 | **Node reboot** (brown-out, watchdog) |
| normal | repeats | **Stale data**: TX timer alive, application frozen |
| gap | none | **Gap**: side unknown |

It also reports streams that stopped or started late, error-frame bursts (decoded by class, e.g. bus-off or no-ack), jitter, and bus load. With a DBC loaded you can plot any signal against the timing anomaly. You can copy the findings as Markdown for an issue or chat thread.

## Use

```bash
candump -l can0                     # capture: writes candump-<date>.log
```
Open the site and drop the `.log` file. Adding a `.dbc` is optional; it names the streams, finds counter signals and plots values. Both `candump -l` files and `candump -ta` console output are accepted.

Local:
```bash
npm run serve                       # http://localhost:8000
```

## Evals

```bash
npm test        # parser, DBC decoder, classifier unit tests
npm run eval    # writes eval/results.json; exits 1 if a gate fails
```

| Eval | What | Gate | Latest |
|---|---|---|---|
| Fault injection | 300 synthetic logs, 2,765 injected faults (lost / stall / reboot / stale / stop / jitter / error burst) with ground truth | recall ≥ 95%, precision ≥ 95% | 99.7% / 99.9% |
| Root cause | sender vs logger vs reboot, on detected gaps with a counter | ≥ 95% | 98.5% |
| Clean logs | 100 fault-free logs; every finding counts as a false alarm | ≤ 0.05/min | 0 |
| Decoder | 1,500 random Intel/Motorola, signed/unsigned, 1–64-bit signals vs [cantools](https://github.com/cantools/cantools) | 100% | 1500/1500 |
| Throughput | 1M frames, Node 22, M3 Pro | report only | parse 1.1 s, triage 0.8 s |

Known limit: when a node reboots and its counter was already at its last value before wrapping, the reboot looks the same as a stall (about 1 in 32 cases for a 4-bit counter). Timing phase breaks most of these ties. Those cases make up the remaining root-cause misses in `eval/results.json`.

Regenerate the decoder vectors with `uvx --from cantools python eval/golden/make_vectors.py`, and the demo with `npm run demo`.

## Layout

```
index.html, style.css, src/app.js   UI (no build step, no dependencies)
src/parse.js                        candump parser
src/dbc.js                          DBC parser + signal decoder
src/triage.js                       detection + classification
eval/                               generator, eval runner, cantools golden vectors
```
