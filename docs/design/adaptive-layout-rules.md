# Kronika · адаптивная раскладка: формальная модель

Статус: проект решения (концепт), декабрь 2026 · Источник макетов: `docs/design/ui-tiles-real.html`,
`ui-tiles-edges.html`, `ui-tiles-adaptive.html` · Данные для примеров: запись m1-postgresql
(`bins/kronika-web/ui/fixtures/real-hour.json.gz`, курсор 15:49:58).

Здесь адаптивность записана так, чтобы её можно было запрограммировать: константы геометрии,
входные величины с указанием источника, производные ёмкости, функции выбора для каждой зоны,
порядок вычисления и override. Все пороги — функции геометрии, а не подобранные числа.

## 1. Константы геометрии (px)

| Имя | Значение | Что |
|---|---|---|
| `H_TOP` | 48 | верхняя строка |
| `H_SEC` | 34 | строка раздела |
| `H_REASON` | 28 | строка причины «⟲ …» (всегда своей строкой под разделом) |
| `G` | 8 | зазор сетки и отступ тела |
| `P` | 8 | отступ тела |
| `H_TH` | 28 | шапка плитки |
| `H_CH` | 34 | шапка таблицы (одна строка с префиксом группы) |
| `R_ROOMY` | 30 | строка «влезает» |
| `R_COMPACT` | 26 | строка «не влезает» |
| `H_SHELF` | 30 | полка |
| `H_CARD` / `W_CARD_MIN` | 160 / 460 | карточка записи |
| `H_TILE_MIN` | `H_TH + 4·R_SPARK` = 148 | минимальная плитка спарклайнов (`R_SPARK` = 30) |
| `N_COLS` | 2 | плиток в ряду зоны |
| `K_POINTS` | 10 | минимум точек для линии |
| `K_MAP` / `K_MAP_MAX` | 10 / 64 | строк карты до «топ-N + Other» / до принудительного уровня групп |
| `K_GROUP_SCREENS` | 4 | во сколько экранов строк группировка окупается |

Шаблоны страниц задают стандартные высоты строк сетки: `H_TOP_ROW` = 196 (состояние + график),
`H_MID` = 224–230 (средняя строка), полка 0 или `H_SHELF`.

## 2. Входные величины и источники

| Величина | Откуда | Когда известно |
|---|---|---|
| `H`, `W` окна | viewport | сразу |
| `N` — строк после фильтра и группировки | таблица (`use-table.tsx`, счётчик `Loaded k of n`) | после ответа API (сообщение о числе строк приходит с первой страницей) |
| `N_groups` — групп по команде / роли / схеме | `kronika-index` (агрегаты снимка, уже считаются для карты активности) | со снимком |
| `n_g` — событий в выбранной группе, `n_m` — в развёрнутой минуте | `findings` (`events-groups.ts`) | до загрузки строк |
| ряд: `points`, `min`, `max` | статистика графика (`metrics-time.md`, «Статистика графиков») | с рядом |
| `k` — записанных групп показателей | метаданные записи (`availableSections`) | до загрузки рядов |
| `u` — незаписанных групп | реестр разделов минус записанные | до загрузки |
| `m` — строк карты (группы или объекты) | карта активности | со снимком |
| `minutes_h` — записанных минут в часе | индекс записи (`fromUs…toUs` сегментов) | сразу |
| `w_i` — ширины столбцов | `column-size.ts` / замер после первой раскладки | после раскладки |

## 3. Производные ёмкости

```
H_BODY     = H − H_TOP − 2·P − H_SEC − G − (H_REASON + G)
H_TBL_MAX  = H_BODY − H_TOP_ROW − H_MID − 2·G − (H_SHELF + G  если полка есть)
H_CHART_MAX= 2·H_TOP_ROW
H_TBL_MIN  = H_TH + H_CH + 4·R_COMPACT                      // 166
C_ROOMY    = ⌊(H_TBL_MAX − H_TH − H_CH) / R_ROOMY⌋
C_COMPACT  = ⌊(H_TBL_MAX − H_TH − H_CH) / R_COMPACT⌋
K_CARDS    = min(8, 2·⌊W_TBL / W_CARD_MIN⌋·max(1, ⌊(H_TBL_MAX − H_TH) / H_CARD⌋))
K_GROUP    = K_GROUP_SCREENS · C_COMPACT
K_TILES    = ⌊(H_ZONE + G) / (H_TILE_MIN + G)⌋·N_COLS,  H_ZONE = H_BODY − H_TOP_ROW − G − (H_SHELF + G)
```

Вычисленные значения:

| Окно | H_BODY | H_TBL_MAX | C_ROOMY | C_COMPACT | K_CARDS | K_GROUP | K_TILES |
|---|---|---|---|---|---|---|---|
| 1440×900 | 758 | 278 | 7 | 8 | 6 | 32 | 6 |
| 1920×1080 | 938 | 458 | 13 | 15 | 8 | 60 | 8 |
| 1366×768 | 626 | 146 | — | — | — | — | — |

При `H_TBL_MAX < H_TBL_MIN` (1366×768) сетка фиксированной высоты невозможна: включается шаблон
«высокий» — тело прокручивается, `H_TBL = 2·H_TBL_MIN`, правила ниже применяются к нему.

## 4. Функции выбора

```ts
type TableVariant = 'empty' | 'cards' | 'groups' | 'fit' | 'overflow';

function tableVariant(n: number, g: Geometry, o: Override): Variant {
  if (o.table) return o.table;                                  // override из URL
  if (n === 0) return 'empty';
  if (n <= g.K_CARDS) return 'cards';
  if (n >= g.K_GROUP) return 'groups';                          // затем n := N_groups (+ раскрытые) и снова с шага K_CARDS
  if (n <= g.C_ROOMY) return 'fit';                             // H_NAT = H_TH + H_CH + n·R_ROOMY; freed → графику, ≤ H_CHART_MAX − H_TOP_ROW
  return 'overflow';                                            // R_COMPACT, sticky, прокрутка
}

function columnsVariant(widths: number[], wTile: number, lens?: Lens): 'all' | 'lens' {
  return sum(widths) <= wTile - 2*P || !lens ? 'all' : 'lens';  // 'lens' ⇒ sticky первых двух столбцов с offset = накопленная ширина
}

function eventsVariant(n: number, g: Geometry, o: Override): 'shelf' | 'list' | 'minutes' {
  if (o.events) return o.events;
  if (n === 0) return 'shelf';
  return n <= g.C_ROOMY ? 'list' : 'minutes';                   // внутри минуты: n_m ≤ C_ROOMY ⇒ список, иначе «▸ n_m»
}

function chartVariant(s: Series, o: Override): 'missing' | 'points' | 'flat' | 'line' {
  if (o.chart) return o.chart;
  if (!s || s.points.length === 0) return 'missing';
  if (s.points.length < K_POINTS) return 'points';
  if (s.min === s.max) return 'flat';                           // плитка в строку: сейчас · мин · макс · «без изменений»
  return 'line';
}

function tilesVariant(k: number, u: number, g: Geometry, prio: (tile) => number, o: Override): 'collapsed' | 'all' | 'shelf' {
  if (o.tiles) return o.tiles;
  if (k === 0) return 'collapsed';                              // зона схлопывается, H_MID → таблице
  if (k <= g.K_TILES) return 'all';                             // u > 0 ⇒ одна строка на полке «Не записаны: u групп ▸»
  return 'shelf';                                               // развёрнуты первые K_TILES по prio: (есть находка в группе, дисперсия ↓, имя)
}

function mapVariant(m: number, o: Override): 'empty' | 'map' | 'top' | 'groupsOnly' {
  if (o.map) return o.map;
  if (m === 0) return 'empty';
  if (m <= K_MAP) return 'map';
  if (m <= K_MAP_MAX) return 'top';                             // топ-10 + Other
  return 'groupsOnly';
}

function hourVariant(minutes: number): 'empty' | 'full' | 'partial' {
  return minutes === 0 ? 'empty' : minutes === 60 ? 'full' : 'partial';  // partial ⇒ лента часов, заливка minutes/60, ось по записанному отрезку
}
```

## 5. Порядок вычисления

1. **До загрузки строк** (по метаданным и счётчикам): `hourVariant`, `tilesVariant`, `chartVariant`
   (по статистике ряда), `eventsVariant` (по `n_g`), `mapVariant`, шаг `groups` таблицы (по `N_groups`).
2. **После первой раскладки** (нужны ширины): `columnsVariant`; `fit | overflow` — по `C_ROOMY`
   (высота плитки известна из шаблона, поэтому тоже считается до отрисовки строк).
3. Оба прохода — чистые функции `(counts, geometry, viewport, override) ⇒ variant`. Одинаковые
   входы всегда дают одинаковый вариант; ничего не зависит от истории действий.

## 6. Override и видимость

* URL: `view.table=flat|cards|groups`, `view.events=list|minutes`, `view.chart=line|flat|points`,
  `view.tiles=all|shelf`, `view.map=groups|objects`. Override действует до сброса (`view.reset=1`) и
  переживает смену курсора в пределах раздела.
* Строка причины под разделом: `⟲ {мера} {≤|>} {порог} → {что выбрано} · <u>{override}</u>`.
  При override: `⟲ вручную: {variant} · <u>авто</u>`.

## 7. Примеры на записи m1-postgresql (1440×900: C_ROOMY 7, C_COMPACT 8, K_CARDS 6, K_GROUP 32)

Формулы §3–§4 — норма; примеры ниже вычислены по ним (в ранней версии этого раздела пороги были
другими, и те примеры неверны: 5 строк — это `cards`, а не `fit`; 41 строка — `groups`, а не `overflow`).

| Экран | Вход | Решение |
|---|---|---|
| Активность, фильтр «активные» | n = 5 | `cards` (5 ≤ K_CARDS 6): карточки записей |
| Процессы, group:odyssey | n = 2 | `cards` (2 ≤ 6) |
| Активность, 7 строк (например System) | n = 7 | `fit` (n = C_ROOMY): H_NAT = 28 + 34 + 210 = 272 ≤ 278 |
| Активность, 20 строк | n = 20 | `overflow` (20 > 7, < 32): R_COMPACT, sticky, Lens, прокрутка |
| Активность, все | n = 41 | `groups` (41 ≥ 32): n := N_groups, затем снова выбор |
| Процессы | n = 263 | `groups` (263 ≥ 32): n := 10 групп → `fit` по группам; раскрытая группа добавляет свои строки |
| Events, checkpoints | n_g = 2 | `list`; errors n_g = 567 → `minutes` |
| Блокировки, Lock waits | min = max = 0 | `flat`: плитка в строку |
| Host | k = 4, u = 5 | `all` + одна строка «Не записаны: 5 групп ▸» |
| Запись | minutes_h(15) = 23, (16) = 12 | `partial`: лента с заливкой 38% и 20% |

Override: `view.table=flat` с n = 41 → `overflow` (без группировки); `view.table=cards` с n = 263 → `cards`;
`view.table=groups` с n = 5 → `groups`. При 1920×1080 (C_ROOMY 13, K_CARDS 8, K_GROUP 60): 10 → `fit`,
30 → `overflow`, 100 → `groups`.

Замечание для макетов `ui-tiles-adaptive.html`: пары «5 ≤ 12 → полные строки» и «41 > 12 → compact»
показывали принцип; после сведения с формулами пара для 1440×900 читается как «7 → fit, 20 → overflow»,
а 5 и 41 строк попадают в `cards` и `groups` соответственно.

## 8. Что проверить перед внедрением

* `C_ROOMY` зависит от шаблона страницы; в макетах высоты плиток отличались на 20–40px, поэтому
  числа видимых строк в скриншотах (10–12) не совпадают с формулой (7–8) — нормой считается формула.
* `N` приходит с первой страницей (`Loaded k of n`); для `groups` нужно `N_groups` до загрузки —
  агрегаты снимка в `kronika-index`.
* Проверить на записях: час без процессов (N = 0), 2000 PID (groups + map top), без PostgreSQL
  (k = 0 → зона схлопывается), полный час (hourVariant = full).
