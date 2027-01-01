# Kronika

[English version](README.md)

Kronika сохраняет метрики Linux, статистику PostgreSQL, планы запросов и
события из журналов PostgreSQL/PgBouncer. Сборщик работает на наблюдаемой машине
Linux либо записывает только данные PostgreSQL с локального или удалённого сервера.
Веб-интерфейс показывает нагрузку, процессы, запросы и блокировки за выбранный
час и их изменения во времени.

![Использование CPU и значения показателей процессов за записанный час](docs/images/processes.png)

[Открыть интерактивный пример](https://pgtoolz.github.io/Kronika/) ·
[Скачать автономный HTML 1.6.0](https://github.com/pgtoolz/Kronika/releases/download/v1.6.0/kronika-v1.6.0.html) ·
[SHA-256](https://github.com/pgtoolz/Kronika/releases/download/v1.6.0/kronika-v1.6.0.html.sha256)

Запись за 21 сентября 2026 года, 08:59:46–09:59:46 UTC:
[Processes](https://pgtoolz.github.io/Kronika/?at=1789984000000000&view=processes&lens=cpu&lane=cg_cpu_share) ·
[Activity](https://pgtoolz.github.io/Kronika/?at=1789984000000000&view=pg.activity) ·
[Statements](https://pgtoolz.github.io/Kronika/?at=1789984000000000&view=pg.statements) ·
[Plans](https://pgtoolz.github.io/Kronika/?at=1789984000000000&view=pg.plans) ·
[Host](https://pgtoolz.github.io/Kronika/?at=1789984000000000&view=host.overview) ·
[Events](https://pgtoolz.github.io/Kronika/?at=1789984000000000&view=events).

## Установка и запуск

[Установите Kronika 1.6.0](INSTALL.ru.md) из [архива для Linux](docs/releases.ru.md#download)
или [соберите из исходников](docs/build.ru.md).

Выберите `local` для метрик Linux и, при необходимости, PostgreSQL в той же VM
или pod. Режим `postgresql` подходит для удалённого сервера или сбора только
метрик базы данных.

### Linux и при необходимости PostgreSQL

Запустите сбор метрик Linux:

```sh
sudo /usr/local/bin/kronika-collector \
  --storage-dir /var/lib/kronika
```

<a id="linux-и-postgresql"></a>
Для PostgreSQL на машине сборщика укажите строку подключения через `--pg-dsn`
при запуске. Используйте учётную запись PostgreSQL с
[правами для сбора данных](INSTALL.ru.md#5-postgresql).

```sh
sudo /usr/local/bin/kronika-collector \
  --storage-dir /var/lib/kronika \
  --pg-dsn 'host=127.0.0.1 port=5432 user=kronika_monitor password=replace-with-password dbname=postgres sslmode=disable'
```

В этом режиме `local`, выбранном по умолчанию, сборщик также узнаёт путь
текущего журнала PostgreSQL. Если файл доступен для чтения на машине сборщика,
`--pg-log` не нужен.

Для этого локального запуска не задавайте `--postgres-effective-cpus`
и `KRONIKA_POSTGRES_EFFECTIVE_CPUS`: число CPU берётся из записанных снимков машины.

### Только PostgreSQL — локальный или удалённый сервер

```sh
sudo install -d -m 0700 -o "$(id -u)" /var/lib/kronika

/usr/local/bin/kronika-collector \
  --mode postgresql \
  --storage-dir /var/lib/kronika \
  --pg-dsn 'host=pg.example.net port=5432 user=kronika_monitor password=replace-with-password dbname=postgres'
```

Если число CPU PostgreSQL известно, добавьте `--postgres-effective-cpus 4`,
заменив `4` нужным числом.
Без него SQL-метрики доступны, а PostgreSQL Health неизвестен. Подробнее — в [настройках сборщика](bins/kronika-collector/README.ru.md#remote-postgresql).

Чтобы собирать данные нескольких серверов PostgreSQL, запустите для каждого
из них процесс `kronika-collector` со своим DSN и отдельным каталогом хранения. См.
[пример двух серверов](bins/kronika-collector/README.ru.md#several-postgresql-servers).

### Просмотр данных

Запустите `kronika-web`, указав каталог данных сборщика.

#### Для режима `local`

```sh
sudo /usr/local/bin/kronika-web --storage-dir /var/lib/kronika \
  --listen 0.0.0.0:8080
```

#### Для режима `postgresql`

```sh
/usr/local/bin/kronika-web --storage-dir /var/lib/kronika \
  --listen 0.0.0.0:8080
```

Откройте `http://<server-ip>:8080`.

Для входа по паролю добавьте `--user kronika --password 'replace-with-a-random-password'`.
Параметры командной строки имеют приоритет над переменными окружения;
существующие настройки сервисов `KRONIKA_WEB_*` продолжают работать. Полный
список параметров показывает `kronika-web --help`.

[Настройка systemd](docs/services.ru.md) описывает запуск
обеих программ как служб и изменение настроек уже работающей службы.

### Место на диске

Ориентир для PostgreSQL с примерно 500 таблицами и 3000 индексами —
**около 200 MB сжатых записей в сутки**. Объём зависит от интервалов сбора,
числа записываемых объектов и уникальных запросов.

По умолчанию лимит хранения — **2 GiB** (`--retention`), включая журналы и индексы.
При превышении лимита сборщик удаляет самые старые завершённые записи и их индексы.

`auto` и `auto:P` вместо фиксированного объёма задают целевую долю занятого места
на всей файловой системе хранилища. Правила ротации и автоматический режим —
в [настройках хранения](bins/kronika-collector/README.ru.md#storage).

Чтобы хранить записи дольше, чем на локальном диске, [настройте выгрузку в S3 или Google Cloud Storage](bins/kronika-collector/README.ru.md#архив-в-объектном-хранилище).
[Web](bins/kronika-web/README.ru.md#архив) может читать только архив или совмещать
его с локальными записями. Недостающие сегменты он скачивает по запросу и сохраняет
в кэше на диске.

## Данные и представления

| Область | Что можно посмотреть | Справочник |
| --- | --- | --- |
| Processes — процессы | Команда, состояние и номер процесса (PID), использование CPU, память, чтение и запись на диск, дерево процессов и активность за час. | [Метрики Linux](docs/metrics-linux.ru.md) |
| Host — система | CPU, память, ожидание ресурсов (PSI), сеть и диски, свободное место и связи устройств, лимиты и использование ресурсов cgroup. | [Метрики Linux](docs/metrics-linux.ru.md) |
| Overview, Activity, Locks, Vacuum — работа PostgreSQL | Общая нагрузка, сеансы и ожидания, цепочки блокировок, длительность запросов и транзакций, ход очистки таблиц. | [Метрики PostgreSQL](docs/metrics-postgresql.ru.md) |
| Statements и Plans — запросы и планы | Число вызовов, время выполнения и планирования, чтение страниц и временных файлов, запись журнала WAL, текст SQL и плана. | [Метрики PostgreSQL](docs/metrics-postgresql.ru.md) |
| Databases, Tables, Indexes — объекты PostgreSQL | Настройки, размеры, чтение и изменение данных, обслуживание и возраст транзакций. Объединение объектов по базе, схеме и табличному пространству. | [Метрики PostgreSQL](docs/metrics-postgresql.ru.md) |
| Events — события | Диагностические сигналы и записи журналов PostgreSQL/PgBouncer. Переход от отметки Deadlocks к записи журнала при однозначном совпадении. | [Управление интерфейсом](docs/features.ru.md) |
| Время и графики | Общая шкала времени сохраняет показатель и курсор при смене раздела. Сравнение до трёх показателей за час или пять минут, карты активности и распределения. | [Время и вычисления](docs/metrics-time.ru.md) |

[Руководство по интерфейсу](docs/features.ru.md) описывает выбор показателей,
группировку, поиск, сортировку, просмотр подробностей (Inspector), графики
и экспорт. В [руководстве оператора](docs/operator-guide.ru.md) — четыре
примера с расчётами по записи за 5 сентября.

![Записанный запрос, текст SQL и активность за интервал](docs/images/statements.png)

![Записанный план выполнения и связанный SQL](docs/images/plans.png)

## Сбор и доступ

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/architecture-ru-dark.svg">
  <img alt="Сборщик получает данные Linux и PostgreSQL, а веб-сервер передаёт запись браузеру и MCP-клиентам" src="docs/images/architecture-ru.svg">
</picture>

Интервалы сбора по умолчанию: процессы — 5 секунд, основные метрики Linux —
10 секунд, метрики PostgreSQL — 30 секунд, таблицы и индексы — 300 секунд.
[Настройки сборщика](bins/kronika-collector/README.ru.md) описывают источники
данных, интервалы, права доступа и удаление старых записей.

Веб-сервер обслуживает браузер, HTTP API и MCP на одном адресе и порту.
Панель **AI** содержит настройки подключения.
[Инструменты MCP](docs/features.ru.md#mcp) возвращают срезы PostgreSQL
и Linux из архива, SQL и планы по ID, числовые ряды Linux с временем пиков
и минимумов, рейтинги, события и подробности строк.

## Переносимый HTML-экспорт

**Export** сохраняет выбранный интервал вашей записи в один интерактивный
HTML-файл. Он содержит интерфейс и данные: таблицы, поиск и графики работают
без сервера и сетевого подключения.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/report-export-ru-dark.svg">
  <img alt="Сохранение интервала записи в интерактивный HTML-файл для просмотра без сервера" src="docs/images/report-export-ru.svg">
</picture>

[kronika-dump](bins/kronika-dump/README.ru.md) читает хранилище и извлекает
интервал в отдельный файл записи ZMS, а [kronika-report](bins/kronika-report/README.ru.md) преобразует
ZMS в HTML.

## Поддержка браузеров

Kronika в первую очередь ориентирована на **Chrome/Chromium 111+** и **Firefox
128+**, также поддерживается **Safari 16.4+ в macOS 13.3+ и iOS/iPadOS 16.4+**
(Edge 111+ следует границе Chrome). Переносимым HTML-отчётам дополнительно нужны
потоковая распаковка gzip (`DecompressionStream`) и WebAssembly. Если обязательная
возможность недоступна, отчёт показывает локализованное сообщение вместо пустой
страницы. Более старые браузеры не поддерживаются, полифиллы не поставляются.

Автоматические браузерные проверки сейчас выполняются в headless
Chrome/Chromium и Playwright WebKit. Нативный Safari.app, точная граница
Safari 16.4, физические iPhone/iPad, VoiceOver и сохранение файла на устройствах
в этот автоматический набор не входят: такие проверки фиксируются отдельно,
а невыполненная проверка не отмечается как PASS.

## Документация

- Настройка: [Установка](INSTALL.ru.md) · [Архивы и CI](docs/releases.ru.md) · [Сервисы](docs/services.ru.md) · [Сбои хранения](docs/storage-recovery.ru.md) · [Сборка](docs/build.ru.md)
- Справочники: [Интерфейс](docs/features.ru.md) · [Время](docs/metrics-time.ru.md) · [Linux](docs/metrics-linux.ru.md) · [PostgreSQL](docs/metrics-postgresql.ru.md) · [MCP](docs/mcp-clients.ru.md)
- Программы: [Сборщик](bins/kronika-collector/README.ru.md) · [Веб-сервер](bins/kronika-web/README.ru.md) · [Dump](bins/kronika-dump/README.ru.md) · [Report](bins/kronika-report/README.ru.md)
- Записанные поля: [Linux](docs/type-registry/os.ru.md) · [Метрики PostgreSQL](docs/type-registry/postgresql-metrics.ru.md) · [События PostgreSQL](docs/type-registry/postgresql.ru.md) · [События PgBouncer](docs/type-registry/pgbouncer.ru.md)
- Разработка: [Библиотеки](crates/README.ru.md) · [Формат сегмента](crates/kronika-format/README.ru.md) · [Демонстрационная нагрузка для разработки](bins/kronika-demo/README.ru.md)

[Лицензия MIT](LICENSE).
