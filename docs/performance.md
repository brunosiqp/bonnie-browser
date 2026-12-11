# Performance

This page reports one measurement of Bonnie Browser next to Microsoft Edge and Google Chrome on the same machine: start time, memory with 10 and with 30 tabs, and CPU use while idle. The raw numbers are in [performance.json](performance.json), written by `tools/perf/measure.mjs`.

The short version: Bonnie starts more slowly than both, uses about as much memory with 10 tabs and more memory with 30 tabs, and uses little CPU while idle.

## Results

Measured on 2026-12-11.

| | Bonnie | Microsoft Edge | Google Chrome |
|---|---:|---:|---:|
| Version | 1.0.0.0 (as reported by the measured build) | 158.0.4370.61 | 160.0.8195.19 |
| Start, median of 5 | 556 ms | 451 ms | 331 ms |
| Start, fastest and slowest | 523 to 581 ms | 432 to 473 ms | 318 to 369 ms |
| Memory with 10 tabs | 331 MB | 317 MB | 302 MB |
| Memory with 30 tabs | 723 MB | 629 MB | 550 MB |
| Processes with 10 tabs | 14 | 20 | 23 |
| Processes with 30 tabs | 34 | 37 | 37 |
| Idle CPU with 30 tabs, share of one core | 1.0 % | 2.4 % | 1.0 % |

## How to read it

- **Start.** Bonnie is the slowest of the three. Its median is 105 ms behind Edge (23 % more) and 225 ms behind Chrome (68 % more). The slowest Chrome start was faster than the fastest Bonnie start.
- **Memory with 10 tabs.** The three are close. Bonnie uses 14 MB more than Edge (4 %) and 29 MB more than Chrome (10 %).
- **Memory with 30 tabs.** Bonnie uses the most: 94 MB more than Edge (15 %) and 173 MB more than Chrome (31 %). Going from 10 to 30 tabs costs Bonnie about 20 MB for each tab, against about 16 MB in Edge and 12 MB in Chrome.
- **Idle CPU.** Bonnie and Chrome used 1 % of one core, and Edge 2.4 %. The differences are small, and one run of 30 seconds does not separate them reliably.
- **Processes.** Bonnie runs fewer processes. This is a count, not a quality: the other two browsers start helper services that Bonnie does not have.

Bonnie is an Electron application: its interface is a web page of its own, and every tab is a view created by the main process. That costs start time and memory compared with a browser whose interface is native code. The numbers above are the size of that cost on this machine.

## Method

- **Machine:** AMD Ryzen 5 5600 (6 cores, 12 logical processors), 16 GB of memory, Windows 11 Pro 10.0.26300.
- **Profiles:** every browser runs on a new, empty profile in a temporary directory. Nothing is read from or written to an existing profile. No extensions are installed.
- **Pages:** the same local pages for every browser, served from the loopback interface by the measuring script. Each page has a heading, a grid of 40 coloured cells, 30 paragraphs of text and a script that builds a list of 20,000 items. No network is involved.
- **Start time:** milliseconds from starting the process until the script of the first page has run. The measuring script asks the browser for its list of pages every 15 ms, so each sample is up to that much too long. The process is started cold each time, with the program files already in the cache of the operating system. One start warms the cache and is not counted; the table gives the median of the next 5.
- **Memory:** the private working set of the whole process tree, read 20 seconds after the last tab has loaded, once with 10 tabs and once with 30.
- **Idle CPU:** the CPU time used by the whole process tree during 30 seconds with 30 tabs open and nothing happening, as a share of one core.
- **Background work is turned off for all three.** Edge and Chrome are started with first-run steps, sync, component updates and background networking off. Bonnie is started with the agent platform off, without registering with Windows and with the update check postponed.

To repeat it, build the application and run:

```sh
node tools/perf/measure.mjs --bonnie <path to Bonnie.exe> --runs 5 --out docs/performance.json
```

## What this does not show

- It is one machine and one run of the script. Another machine, another day or another version of any of the three browsers will give other numbers.
- The pages are synthetic and identical. Real sites differ in scripts, media and advertising, and Bonnie blocks trackers by default while this test has none to block.
- Tabs are loaded and left alone. The test does not measure scrolling, video, page load speed over a network or responsiveness under load.
- Bonnie suspends tabs that have been inactive for 30 minutes. The measurement ends long before that, so the effect is not in the numbers.
- The agent platform is switched off in Bonnie during the measurement. In daily use it runs inside the application, so start time and memory are somewhat higher than in the table. By how much was not measured.
- Start time is measured with warm files. The first start after a reboot is slower for every browser and was not measured.
