# Changelog

## [0.11.0](https://github.com/AxiaCoder/cloitre/compare/v0.10.0...v0.11.0) (2026-12-16)


### Features

* **widgets:** a global GitHub widget lists every open pull request the user is expected to act on, on every project ([#134](https://github.com/AxiaCoder/cloitre/issues/134)) ([d45b5a9](https://github.com/AxiaCoder/cloitre/commit/d45b5a92deca4d818b6577dcf7472f7680dad335))


### Bug Fixes

* **keys:** Shift+Enter sent a plain Enter and submitted the prompt ([#131](https://github.com/AxiaCoder/cloitre/issues/131)) ([3237c41](https://github.com/AxiaCoder/cloitre/commit/3237c416749aecf0baf7efe57ed86a87acd84eb6))

## [0.10.0](https://github.com/AxiaCoder/cloitre/compare/v0.9.0...v0.10.0) (2026-12-11)


### Features

* **widgets:** the installed app shows a bundled GitHub widget listing the open pull requests of the shown project ([#126](https://github.com/AxiaCoder/cloitre/issues/126)) ([ea19fce](https://github.com/AxiaCoder/cloitre/commit/ea19fcea57de5a1b7c948a9f0acb477f4c7041db))


### Bug Fixes

* **csp:** fonts under 4 KB were inlined as data URLs and blocked by the release CSP ([#129](https://github.com/AxiaCoder/cloitre/issues/129)) ([8599b01](https://github.com/AxiaCoder/cloitre/commit/8599b016b3475b96223cbb0f6c1cfb53276a0602))

## [0.9.0](https://github.com/AxiaCoder/cloitre/compare/v0.8.0...v0.9.0) (2026-11-27)


### Features

* **power:** the computer stays awake while a session works ([#107](https://github.com/AxiaCoder/cloitre/issues/107)) ([1a8f0b2](https://github.com/AxiaCoder/cloitre/commit/1a8f0b2e594add248c5035ac854f4ec8d7e5d821))


### Bug Fixes

* **build:** a build left the generated permission files modified ([#102](https://github.com/AxiaCoder/cloitre/issues/102)) ([1fc89e1](https://github.com/AxiaCoder/cloitre/commit/1fc89e1e3655dbfea6c568469b0d0d220eafa6c5))
* **pty:** closing a tab closed the browser claude had started ([#106](https://github.com/AxiaCoder/cloitre/issues/106)) ([2f125d0](https://github.com/AxiaCoder/cloitre/commit/2f125d05f9140e54843d0283afd6c0e56e230ec2))
* **pty:** closing a tab closed the Chrome Claude in Chrome had made claude open ([#108](https://github.com/AxiaCoder/cloitre/issues/108)) ([c9bb80a](https://github.com/AxiaCoder/cloitre/commit/c9bb80aa6b0da8949b5066dd24ae63ce54aeecff))

## [0.8.0](https://github.com/AxiaCoder/cloitre/compare/v0.7.0...v0.8.0) (2026-11-26)


### Features

* **tabs:** a session left idle stops after a set delay ([#92](https://github.com/AxiaCoder/cloitre/issues/92)) ([0cc4e9f](https://github.com/AxiaCoder/cloitre/commit/0cc4e9fe995be897afb4a61b05de728049b12020))


### Bug Fixes

* **pty:** a missing conpty.dll was looked for in the current folder and PATH ([#99](https://github.com/AxiaCoder/cloitre/issues/99)) ([605d150](https://github.com/AxiaCoder/cloitre/commit/605d1502bbcfd29663f1794d16d3e273841db1e7))
* **tabs:** a drop left the file explorer in the foreground ([#95](https://github.com/AxiaCoder/cloitre/issues/95)) ([1d308e4](https://github.com/AxiaCoder/cloitre/commit/1d308e4f82f11809ae13ce0356f5934bcd9d8ec0))
* **tabs:** a tab title could reorder or hide its label with invisible format characters ([#101](https://github.com/AxiaCoder/cloitre/issues/101)) ([a9b264b](https://github.com/AxiaCoder/cloitre/commit/a9b264b3bd1d90cef0c7604fd59ba844166f8721))
* **tabs:** closing a tab while claude was starting turned off its fullscreen renderer ([#96](https://github.com/AxiaCoder/cloitre/issues/96)) ([231ace4](https://github.com/AxiaCoder/cloitre/commit/231ace406de6158845eba4c35ee2d390f7833222))
* **tabs:** switching projects resized the session to a DOM-renderer width first ([#98](https://github.com/AxiaCoder/cloitre/issues/98)) ([b504084](https://github.com/AxiaCoder/cloitre/commit/b5040849dda1723c1ad2c36629eb6be64b0e7f78))

## [0.7.0](https://github.com/AxiaCoder/cloitre/compare/v0.6.0...v0.7.0) (2026-11-17)


### Features

* **tabs:** a file dropped on a tab types its path into the session ([#83](https://github.com/AxiaCoder/cloitre/issues/83)) ([f11c7d6](https://github.com/AxiaCoder/cloitre/commit/f11c7d6a9e96eeebaa9a481b86f150163dd5c8a0))
* **tabs:** an image pasted with Ctrl+V reaches the session ([#85](https://github.com/AxiaCoder/cloitre/issues/85)) ([8a67bdd](https://github.com/AxiaCoder/cloitre/commit/8a67bdd9317f6797042e75eba1e09fc042fcbe9f))
* **tabs:** files copied in the explorer paste as their paths ([#88](https://github.com/AxiaCoder/cloitre/issues/88)) ([7a7b994](https://github.com/AxiaCoder/cloitre/commit/7a7b9947e3ef805b18ad52a715a1a4b99d23ea23))


### Bug Fixes

* **state:** an artifact watch kept a tab working after its turn ([#90](https://github.com/AxiaCoder/cloitre/issues/90)) ([2cd49f0](https://github.com/AxiaCoder/cloitre/commit/2cd49f003a2685c6f956569db523ff0512068867))
* **tabs:** a long folder path squeezed the tab list into a scrollbar ([#87](https://github.com/AxiaCoder/cloitre/issues/87)) ([49ceaa0](https://github.com/AxiaCoder/cloitre/commit/49ceaa0fa991e4bae912253580d04193b559bbdc))

## [0.6.0](https://github.com/AxiaCoder/cloitre/compare/v0.5.0...v0.6.0) (2026-10-28)


### Features

* **tabs:** a tab title showed the status symbol Claude Code puts before the topic ([#80](https://github.com/AxiaCoder/cloitre/issues/80)) ([c4b15e2](https://github.com/AxiaCoder/cloitre/commit/c4b15e290a2c76ca1f521fd4772a7c4d083b909e))

## [0.5.0](https://github.com/AxiaCoder/cloitre/compare/v0.4.0...v0.5.0) (2026-10-26)


### Features

* **rail:** a project with no live session shows as paused ([#76](https://github.com/AxiaCoder/cloitre/issues/76)) ([df2df65](https://github.com/AxiaCoder/cloitre/commit/df2df65d1ecf587a9f2b9d5fd5844bc3a907ddb7))
* **tabs:** a session tab shows the title its session sets, and keeps it across restarts ([#67](https://github.com/AxiaCoder/cloitre/issues/67)) ([8242314](https://github.com/AxiaCoder/cloitre/commit/824231499ea03c2ae81666254893d49c0737cc98))
* **tabs:** a tab and its project show when a session is blocked or done ([#73](https://github.com/AxiaCoder/cloitre/issues/73)) ([b337517](https://github.com/AxiaCoder/cloitre/commit/b337517796da50e3239033002ec7c87e375fdc51))
* **tabs:** a tab and its project show when a session is working or stopped on an error ([#75](https://github.com/AxiaCoder/cloitre/issues/75)) ([217f1da](https://github.com/AxiaCoder/cloitre/commit/217f1da948a79af19e635f1424882d04ebb0dc1f))

## [0.4.0](https://github.com/AxiaCoder/cloitre/compare/v0.3.0...v0.4.0) (2026-10-26)


### Features

* **icon:** the app shows its own icon instead of the Tauri logo ([#63](https://github.com/AxiaCoder/cloitre/issues/63)) ([d410868](https://github.com/AxiaCoder/cloitre/commit/d41086875e5a777bddfeebe2ba04ccc72bc5ca29))
* **marker:** a project marker combines a color and a symbol, with a "No color" choice ([#64](https://github.com/AxiaCoder/cloitre/issues/64)) ([ae37ac8](https://github.com/AxiaCoder/cloitre/commit/ae37ac88fdd800cbfc842be4a23958d0f618d0ec))
* **release:** each release notes a Defender scan and publishes SHA-256 checksums, and the README explains the SmartScreen warning ([#61](https://github.com/AxiaCoder/cloitre/issues/61)) ([e75a252](https://github.com/AxiaCoder/cloitre/commit/e75a252904b86532f6babb2c5a2a4971e2b2e659))


### Bug Fixes

* **menu:** Tab no longer leaves the project menu while it is open ([#66](https://github.com/AxiaCoder/cloitre/issues/66)) ([77d5bc7](https://github.com/AxiaCoder/cloitre/commit/77d5bc7fd813bc070de00e3941ac2bb7685531be))

## [0.3.0](https://github.com/AxiaCoder/cloitre/compare/v0.2.0...v0.3.0) (2026-10-25)


### Features

* **updates:** the app offers newer releases and installs them from signed update files ([#59](https://github.com/AxiaCoder/cloitre/issues/59)) ([d6beb70](https://github.com/AxiaCoder/cloitre/commit/d6beb707ae26c0e9497c08c34dc60cbca050a8df))

## [0.2.0](https://github.com/AxiaCoder/cloitre/compare/v0.1.0...v0.2.0) (2026-10-25)


### Features

* **app:** a development build runs beside the installed app, with its own data folder and a (dev) title ([#45](https://github.com/AxiaCoder/cloitre/issues/45)) ([14013aa](https://github.com/AxiaCoder/cloitre/commit/14013aa729172caadbb48ebe3ce1cfadcf2f3224))
* **app:** launching the app while it runs focuses the running window instead of starting a second instance ([#32](https://github.com/AxiaCoder/cloitre/issues/32)) ([080a62a](https://github.com/AxiaCoder/cloitre/commit/080a62a3d011caa8e535ae7c2bc3011cc9978cbb))
* Claude Code runs in an xterm.js window, and the status line corruption is traced to emoji widths ([#13](https://github.com/AxiaCoder/cloitre/issues/13)) ([6db0168](https://github.com/AxiaCoder/cloitre/commit/6db0168fbef7aab6e618c4f3b8e3b017f73dd257))
* **launch:** claude is found outside a terminal PATH, and the permission list is a tested guarantee ([#21](https://github.com/AxiaCoder/cloitre/issues/21)) ([78aeae3](https://github.com/AxiaCoder/cloitre/commit/78aeae35f0456ee7d24f35f997afc4e214c52024))
* **projects:** a project is always selected when one exists, and the last one comes back on reopen ([#29](https://github.com/AxiaCoder/cloitre/issues/29)) ([7a8efd5](https://github.com/AxiaCoder/cloitre/commit/7a8efd518a6010033d480900df828ff18d2ac538))
* **projects:** claude starts only in a registered project folder, and the list survives a restart ([#22](https://github.com/AxiaCoder/cloitre/issues/22)) ([4de5bdd](https://github.com/AxiaCoder/cloitre/commit/4de5bdd5b24277434a437680c4208ba6b1e4d07d))
* **projects:** each project shows a stored color or an icon, chosen from a right-click menu ([#34](https://github.com/AxiaCoder/cloitre/issues/34)) ([4947b35](https://github.com/AxiaCoder/cloitre/commit/4947b35ecae91017a8082fd1f0b48b5ea1cc37df))
* **projects:** only one folder picker opens at a time ([#36](https://github.com/AxiaCoder/cloitre/issues/36)) ([3ef67f6](https://github.com/AxiaCoder/cloitre/commit/3ef67f6803a49e8bb3033dea177ea61673be940c))
* **projects:** the project menu shows whether a color or an icon is in use, and removes the project ([#50](https://github.com/AxiaCoder/cloitre/issues/50)) ([0fb29b2](https://github.com/AxiaCoder/cloitre/commit/0fb29b282ba9063cf371c0e61dd3c92e12a78110))
* **recordings:** sessions are recorded in development builds only, the 20 newest kept, reads capped at 64 MiB ([#33](https://github.com/AxiaCoder/cloitre/issues/33)) ([1f0f2bd](https://github.com/AxiaCoder/cloitre/commit/1f0f2bd2d1a5926596a180c6979255891b8d943f))
* **sessions:** tabs come back on reopen and resume their own conversation, even after /clear ([#25](https://github.com/AxiaCoder/cloitre/issues/25)) ([9490924](https://github.com/AxiaCoder/cloitre/commit/9490924b230729c63dcfe50e3ab4959feff601ca))
* **shell:** the window follows the mockup, and a session that cannot start shows its full error ([#26](https://github.com/AxiaCoder/cloitre/issues/26)) ([5ddfc40](https://github.com/AxiaCoder/cloitre/commit/5ddfc40517c105403642e652e80531d4015ea4e7))
* **tabs:** each project reopens on the tab that was in front ([#31](https://github.com/AxiaCoder/cloitre/issues/31)) ([90c9c4f](https://github.com/AxiaCoder/cloitre/commit/90c9c4fd275e970275d162a989cddd0584a196ba))
* **tabs:** several tabs per project, each with its own session, and switching stops none ([#24](https://github.com/AxiaCoder/cloitre/issues/24)) ([8c73bb3](https://github.com/AxiaCoder/cloitre/commit/8c73bb3db4dd210a865f73208b3999378a27fd7e))
* **version:** package.json holds the only version number, and the window title shows it ([#55](https://github.com/AxiaCoder/cloitre/issues/55)) ([394ae86](https://github.com/AxiaCoder/cloitre/commit/394ae86d983057b133cdfd0bf52362900af2fd16))


### Bug Fixes

* **keys:** Ctrl+C copies the terminal selection instead of interrupting the session ([#48](https://github.com/AxiaCoder/cloitre/issues/48)) ([fe3ca86](https://github.com/AxiaCoder/cloitre/commit/fe3ca86d7e8ec3e860312a5733ee581776261b8b))
* **pty:** composed emoji reach xterm.js unchanged, through Microsoft's ConPTY 1.25 shipped with the Windows build ([#39](https://github.com/AxiaCoder/cloitre/issues/39)) ([d47442d](https://github.com/AxiaCoder/cloitre/commit/d47442d560ea8492392d7572dc2d0ad7e2361944))
* **pty:** stopping a session left alive the processes claude started in their own console ([#23](https://github.com/AxiaCoder/cloitre/issues/23)) ([0687187](https://github.com/AxiaCoder/cloitre/commit/06871872775557d9a5ee0102d5b6cefa1c6214c7))
