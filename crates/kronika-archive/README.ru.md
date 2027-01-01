# kronika-archive

[English version](README.md)

[Сборщик](../../bins/kronika-collector/README.ru.md#архив-в-объектном-хранилище)
и [Web](../../bins/kronika-web/README.ru.md#архив) используют `kronika-archive`
для работы с ZMS в S3 и Google Cloud Storage.

Сборщик сначала создаёт `<prefix>/YYYY/MM/DD/<SegmentId>.zms`, затем добавляет
запись в каталог `<prefix>/_index/`. Он не перезаписывает ZMS и страницы каталога.
Файл `head.json.zst` содержит ссылки на страницы и последние записи. Сборщик
обновляет его, только если версия не изменилась (ETag в S3, generation в GCS).

## Чтение

Web хранит скачанные ZMS в `ArchiveDiskCache`. Пока запрос держит
`ArchiveCacheLease`, кэш не удалит файл. Если файлы не нужны после перезапуска,
используйте `ArchiveReader`, как в примере ниже. Он проверяет скачанные ZMS
и хранит их в безымянных временных файлах. Выделите каждому экземпляру отдельный
закрытый каталог вне `DATA_ROOT`.

Настройте учётные данные AWS SDK или Google Application Default Credentials.
Для чтения достаточно `s3:GetObject` или `storage.objects.get`.

```rust
use std::{collections::HashSet, error::Error, time::Duration};
use kronika_archive::{
    ArchiveCacheLimits, ArchiveClient, ArchiveProvider, ArchiveReader, DecodeLimits,
    Predecessor, S3Config, UploadDestination,
};
use kronika_format::ReadAt as _;

async fn read_archive(start: i64, end: i64) -> Result<(), Box<dyn Error>> {
    let destination = UploadDestination::new(
        "private-archive-bucket",
        "org/production/node-a",
        ArchiveProvider::S3(S3Config::new("us-east-1", None)?),
    )?;
    let client = ArchiveClient::connect(&destination, Duration::from_secs(30)).await?;
    let mut reader = ArchiveReader::new(
        client,
        DecodeLimits::default(),
        "/var/cache/kronika/node-a-reader",
        ArchiveCacheLimits { max_bytes: 256 * 1024 * 1024, max_files: 16 },
        5 * 1024 * 1024 * 1024,
        Duration::from_secs(30),
    )?;
    let fetched = reader
        .fetch_missing(start..=end, Predecessor::None, &HashSet::new())
        .await?;
    for failure in fetched.failures {
        eprintln!("archive segment {}: {}", failure.id.get(), failure.error);
    }
    for segment in fetched.segments {
        let mut first_byte = [0];
        segment.read_exact_at(&mut first_byte, 0)?;
    }
    Ok(())
}
```

`fetch_missing` выбирает сегменты по `min_ts` и `max_ts`. В последнем аргументе
передайте ID уже доступных сегментов, чтобы не скачивать их снова. `Predecessor`
задаёт, какие сегменты до начала интервала нужны для расчётов. Запрос не требует
списка объектов в бакете.

Даже если вызов вернул `Ok`, проверьте `failures`: там перечислены ID сегментов,
которые не удалось скачать или проверить, и причины ошибок.

## Восстановление каталога

Вызовите `CatalogWriter::rebuild` из приложения. У сборщика нет отдельной команды
для восстановления:

```rust
use kronika_archive::{ArchiveClient, CatalogStoreError, CatalogWriter, DecodeLimits, RebuildReport};

async fn rebuild(client: ArchiveClient) -> Result<RebuildReport, CatalogStoreError> {
    CatalogWriter::new(client, DecodeLimits::default()).rebuild().await
}
```

Помимо [прав сборщика](../../bins/kronika-collector/README.ru.md#архив-в-объектном-хранилище)
потребуется `s3:ListBucket` или `storage.objects.list`. Метод запрашивает список
объектов под префиксом. Для каждого нового ZMS он читает конец файла и каталог
секций, оба раза из одной версии. По этим данным нельзя восстановить SHA-256
всего файла и время подтверждения выгрузки.

- Если `head.json.zst` потерян, в каталог попадут только сохранившиеся ZMS.
- Если каталог сохранился, записи о пропавших файлах остаются с пометкой
  `observed_missing`. Следующий вызов `rebuild` снимет её, если обнаружит файл.

Метод записывает новые страницы до обновления `head.json.zst`. Старые страницы
остаются в бакете. Если другой процесс успел изменить каталог, повторите вызов
после `RebuildConflict`. На время большого импорта можно приостановить выгрузку,
не прерывая сбор.

## Хранение и ограничения

Исключите `_index/` из правил удаления ZMS и переноса в холодное хранилище.
Если включено версионирование, настройте срок хранения старых версий
`head.json.zst`. Возраст объекта отсчитывается от даты создания в бакете,
а не от даты в ключе.

- Размер ZMS при выгрузке — до 5 ГиБ. Страница каталога — до 1024 записей.
- По умолчанию `DecodeLimits` допускает до 16 МиБ на сжатый объект, 64 МиБ
  после распаковки и 256 МиБ на все распакованные страницы.
- Для `ArchiveReader` задайте размер кэша, число файлов, максимальный размер
  сегмента и срок, на который запоминается отсутствие файла.
- `rebuild` прерывается с ошибкой, если в списке больше 100 000 страниц
  или 1 000 000 объектов.

[Тесты с RustFS, AWS и GCS](../../bins/kronika-collector/README.ru.md#проверки-архивирования)
