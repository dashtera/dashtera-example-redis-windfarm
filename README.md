# Redis wind farm real-time monitoring dashboard

A Dashtera example: a simulated 80-turbine offshore wind farm streams its state into Redis every second, plus 1 kHz gearbox vibration from one turbine whose bearing is failing. The farm runs a 6-minute story in a loop: a gust front, a turbine trip, a grid limit and a bearing alarm. The data goes into Redis Streams and RedisTimeSeries.

https://github.com/user-attachments/assets/3e13798c-3eac-45b5-a6f8-62a425d15dd0

This repository runs Redis and the wind farm simulator on your own machine with Docker Compose, and connects Redis to [Dashtera](https://dashtera.com/) through the Dashtera gateway. Then build your own dashboard from it. Above is the one we built.

## Requirements

- A Dashtera account. You can use the free trial for this: [start at dashtera.com](https://dashtera.com/).
- Docker (Docker Desktop on Windows and macOS, Docker Engine on Linux).

## Get the data into Dashtera

1. **Clone this repository:**

   ```sh
   git clone https://github.com/dashtera/dashtera-example-redis-windfarm.git
   cd dashtera-example-redis-windfarm
   ```

2. **Create a gateway** as described in the [Dashtera documentation](https://docs.dashtera.com/), and put its Gateway ID and Secret Key in `gateway/config/config.toml`.
3. **Start everything:**

   ```sh
   docker compose up -d
   ```

   The simulator starts writing into Redis right away. The gateway then connects to Dashtera, and a connection named **Wind farm (Redis)** appears under your gateway.

Redis is also on `localhost:6379` if you want to look at the data with `redis-cli`.

To stop: `docker compose down`.

## The data

All data is live: it starts when the simulator starts, and Redis keeps only the last few minutes.

**The farm.** 80 turbines of 8 MW in 8 rows and 10 columns (T01–T80), 640 MW in total, with the wind from the west. Each column further east gets 3 % less wind (wake losses). Every turbine follows a standard power curve: cut-in at 3 m/s, rated 8 MW at 12.5 m/s.

**The story**, repeated every 6 minutes (phase = Unix time in seconds modulo 360):

- about 70 s: a gust front sweeps across the farm from west to east, column by column
- 150–200 s: turbine T12 trips and produces nothing
- 250–310 s: the grid operator limits the farm to 400 MW, and every turbine is curtailed when output would exceed it
- the whole loop: a bearing fault grows in turbine T37's gearbox; at 293 s it reaches the alarm level and T37 is derated to 45 %

| Key              | Type       | Rate                          | Fields                                                                                                                                                                                              | Kept              |
| ---------------- | ---------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| `wind:trend`     | Stream     | 1 entry/s                     | `farm_mw` farm output (MW), `wind_ms` wind at the west edge (m/s), `online` turbines producing, `gearbox_c` T37 gearbox oil (°C), `vib_rms` T37 vibration (mm/s RMS), `t37_power_mw`, `t37_wind_ms` | about 7 min       |
| `wind:fleet`     | Stream     | 80 entries/s, one per turbine | `turbine` (T01–T80), `col` (1–10, west to east), `row` (1–8, south to north), `power_mw`, `wind_ms`                                                                                                 | about 25 s        |
| `wind:grid`      | Stream     | 8 entries/s, one per farm row | `c01`–`c10`: the power (MW) of the row's 10 turbines                                                                                                                                                | the newest 8 rows |
| `wind:vib_g:T37` | TimeSeries | 1,000 samples/s               | T37 gearbox acceleration (g): shaft rate, gear mesh and harmonics, and a bearing-defect tone with sidebands that grows with the fault                                                               | 1 min             |

## Starter queries

Add a dataset from the **Wind farm (Redis)** connection and check **Stream results**, so the dataset updates live.

Farm output and wind (module **Core**, command **XRANGE**). In a line chart, map X to `$time` and Y to `farm_mw` and `wind_ms`:

```
wind:trend - +
```

Power curve of the whole farm (module **Core**, command **XRANGE**). In a scatter chart, map X to `wind_ms` and Y to `power_mw`:

```
wind:fleet - +
```

T37 gearbox vibration (module **Timeseries**, command **TS.RANGE**). In a line chart, map X to `timestamp` and Y to `wind:vib_g:T37_value`:

```
wind:vib_g:T37 - +
```

## How we built ours

**Reading only new data.** With Stream results on, XRANGE and TS.RANGE first load the chart's time window, then poll only for entries newer than the last one received. So `- +` is all a query needs: with the dashboard open, every poll reads only what was added since the previous one.

**A matrix from a stream.** `wind:grid` holds one entry per farm row, and the stream keeps only the newest 8. With **Convert Data to Matrix Format** on, the dataset becomes an 8 × 10 matrix of turbine power for a heatmap.

**Our datasets:**

| Dataset                     | Module     | Command  | Query                | Other                         |
| --------------------------- | ---------- | -------- | -------------------- | ----------------------------- |
| T37 vibration (g), 1 kHz    | Timeseries | TS.RANGE | `wind:vib_g:T37 - +` |                               |
| Fleet (80 turbines)         | Core       | XRANGE   | `wind:fleet - +`     |                               |
| Farm trend (1 s)            | Core       | XRANGE   | `wind:trend - +`     |                               |
| Farm grid (8 x 10 turbines) | Core       | XRANGE   | `wind:grid - +`      | Convert Data to Matrix Format |

**Function:** an **FFT** of `wind:vib_g:T37_value`: sampling rate 1000 Hz, FFT size 512, Hann window, output in dB.

**Panels:**

- **Numeric panels** for farm output, wind speed, turbines producing and T37 vibration, from `wind:trend`.
- **Spectrogram:** the FFT output as a scrolling heatmap, frequency on Y. The gear-mesh lines move with rotor speed, and the bearing-fault lines and sidebands get stronger over the loop.
- **Heatmap** of the farm layout from the farm grid matrix, with a colour scale in MW. The gust front moves across it, T12 goes dark, and the whole farm dims when curtailed.
- **Power curve:** a scatter chart with two point series: all 80 turbines from `wind:fleet`, and T37 in orange from `t37_wind_ms` and `t37_power_mw` in `wind:trend`.
- **3D waterfall:** the same FFT as a scrolling 3D surface of frequency, time and level.
- **Line charts with stacked lanes** for the last 6 minutes: farm output and wind in one chart, T37 gearbox oil temperature and vibration in another, each in its own lane with its own Y axis.

## Ideas for your own version

**Fault alarm on a gauge.** Show `vib_rms` from `wind:trend` on a gauge with its alarm level, next to the numeric panels.

**Smoothing with functions.** Dashtera's **Simple Moving Average** or **Exponential Moving Average** on `farm_mw` shows the trend under the gusts. **Correlation** between `wind_ms` and `farm_mw` shows the power curve flattening at rated power and during the grid limit.

**Statistical charts.** A distribution of `power_mw` from `wind:fleet` shows how many turbines run at rated power and how many fall behind.

**Bar chart of the fleet.** Map `turbine` to X and `power_mw` to Y from `wind:fleet` to see every turbine's latest output side by side.

**More of the vibration.** Set the FFT's Segments above 1 for a finer spectrogram, or feed the FFT's magnitude spectrum to a line chart to see the latest spectrum with its gear-mesh and bearing peaks.

## Troubleshooting

- **The connection doesn't appear.** Check the gateway log with `docker compose logs gateway`, and see the gateway troubleshooting in the [Dashtera documentation](https://docs.dashtera.com/).
- **A dataset stays empty.** Check that the simulator is writing with `docker compose logs generator`, and that `docker compose exec redis redis-cli XLEN wind:trend` grows.
- **The 6-minute charts start short.** Redis keeps only recent data, so after a fresh start the charts fill up as the simulator runs.

## Licence

All data is simulated by `generator/windfarm.js`. The farm, the turbine names and the fault are made up and do not refer to a real farm, operator or turbine manufacturer. Everything in this repository: MIT (`LICENSE`).
