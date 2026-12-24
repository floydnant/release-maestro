mod support;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use support::{fixtures, Engine, Library};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Fixture {
    file: String,
    expected: BTreeMap<MetadataField, ExpectedValue>,
    #[serde(default)]
    extras: Vec<[String; 2]>,
    #[serde(default)]
    artwork: bool,
    #[serde(default)]
    writable: bool,
    #[serde(default)]
    create_tag: bool,
    alias_field: Option<AliasField>,
    binary_marker: Option<String>,
}

#[derive(Deserialize, Serialize, Eq, PartialEq, Ord, PartialOrd)]
#[serde(rename_all = "camelCase")]
enum MetadataField {
    Title,
    Artist,
    AlbumTitle,
    AlbumArtist,
    Genre,
    Track,
    DiscNumber,
    DiscTotal,
    TrackTotal,
    Comment,
    Lyrics,
    MusicalKey,
    Bpm,
    CatalogNumber,
    Label,
    Energy,
    Date,
    Year,
}

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
enum ExpectedValue {
    Text(String),
    Number(f64),
    Null,
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
enum AliasField {
    Energy,
    Bpm,
    MusicalKey,
    Comment,
    CatalogNumber,
    Lyrics,
}

impl AliasField {
    fn name(self) -> &'static str {
        match self {
            Self::Energy => "energy",
            Self::Bpm => "bpm",
            Self::MusicalKey => "musicalKey",
            Self::Comment => "comment",
            Self::CatalogNumber => "catalogNumber",
            Self::Lyrics => "lyrics",
        }
    }
}

fn cases() -> Vec<Fixture> {
    serde_json::from_slice(&std::fs::read(fixtures().join("cases.json")).unwrap()).unwrap()
}

#[test]
fn reads_mp3_metadata_when_a_legacy_lyrics_field_is_malformed() {
    let library = Library::new();
    let path = library.copy("vardae-invocacion-del-cielo.mp3");
    let mut engine = Engine::new();
    let original = engine.request("read_file", library.params(&path));

    let mut bytes = std::fs::read(&path).unwrap();
    // Lyrics3v2 belongs before the optional trailing 128-byte ID3v1 tag.
    let insert_at = if bytes.len() >= 128 && bytes[bytes.len() - 128..].starts_with(b"TAG") {
        bytes.len() - 128
    } else {
        bytes.len()
    };
    let lyrics = "LYRICSBEGINLYR00A04note";
    let legacy_tag = format!("{lyrics}{:06}LYRICS200", lyrics.len());
    bytes.splice(insert_at..insert_at, legacy_tag.bytes());
    std::fs::write(&path, bytes).unwrap();

    let actual = engine.request("read_file", library.params(&path));
    assert!(original["title"].is_string());
    assert_eq!(actual["title"], original["title"]);
    assert_eq!(actual["artist"], original["artist"]);
}

#[test]
fn reads_and_preserves_aiff_comment_chunks() {
    use lofty::{
        config::{ParseOptions, WriteOptions},
        file::AudioFile,
        iff::aiff::{AiffFile, AiffTextChunks, Comment},
        tag::TagExt,
    };

    let library = Library::new();
    let path = library.copy("spunoff-el-sueno-untagged.aiff");
    let comments = vec![
        Comment {
            text: "Comment stored in the AIFF COMT chunk".into(),
            timestamp: 123,
            ..Comment::default()
        },
        Comment {
            text: "Second native AIFF comment".into(),
            timestamp: 456,
            ..Comment::default()
        },
    ];
    AiffTextChunks {
        comments: Some(comments.clone()),
        ..AiffTextChunks::default()
    }
    .save_to_path(&path, WriteOptions::new())
    .unwrap();

    let mut engine = Engine::new();
    let metadata = engine.request("read_file", library.params(&path));
    assert_eq!(metadata["comment"], comments[0].text);

    let mut params = library.params(&path);
    params["update"] = json!({"title": "Title edit"});
    let updated = engine.request("write_tags", params);
    assert_eq!(updated["title"], "Title edit");
    let aiff =
        AiffFile::read_from(&mut std::fs::File::open(path).unwrap(), ParseOptions::new()).unwrap();
    let chunks = aiff.text_chunks().unwrap();
    assert_eq!(chunks.comments.as_ref(), Some(&comments));
    assert!(chunks.annotations.as_ref().is_none_or(Vec::is_empty));
}

#[test]
fn reads_vorbis_slash_pairs() {
    let library = Library::new();
    let mut engine = Engine::new();
    for extension in ["flac", "ogg", "opus"] {
        let path = library.copy(&format!("numbers-pairs.{extension}"));
        let metadata = engine.request("read_file", library.params(&path));
        assert_eq!(metadata["track"], 3, "{extension}");
        assert_eq!(metadata["trackTotal"], 12, "{extension}");
        assert_eq!(metadata["discNumber"], 1, "{extension}");
        assert_eq!(metadata["discTotal"], 2, "{extension}");
    }
}

fn assert_fields(actual: &Value, expected: &Value, context: &str) {
    for (key, value) in expected.as_object().unwrap() {
        if value.is_number() && actual[key].is_number() {
            assert_eq!(actual[key].as_f64(), value.as_f64(), "{context}: {key}");
            continue;
        }
        assert_eq!(&actual[key], value, "{context}: {key}");
    }
}

fn assert_extras(actual: &Value, case: &Fixture) {
    for extra in &case.extras {
        assert!(
            actual["extraMetadata"]
                .as_array()
                .unwrap()
                .contains(&json!(extra)),
            "{} missing {extra:?}: {}",
            case.file,
            actual["extraMetadata"]
        );
    }
}

#[test]
fn fixture_manifest_rejects_unknown_fields_and_invalid_flags() {
    for source in [
        r#"{"file":"x.mp3","expected":{},"writeable":true}"#,
        r#"{"file":"x.mp3","expected":{"titel":"x"}}"#,
        r#"{"file":"x.mp3","expected":{},"writable":"yes"}"#,
        r#"{"file":"x.mp3","expected":{},"aliasField":"musicalkey"}"#,
    ] {
        assert!(serde_json::from_str::<Fixture>(source).is_err(), "{source}");
    }
}

#[test]
fn reads_independently_authored_metadata_across_formats_and_legacy_aliases() {
    let library = Library::new();
    let mut engine = Engine::new();
    for case in cases() {
        let name = case.file.as_str();
        let path = library.copy(name);
        let metadata = engine.request("read_file", library.params(&path));
        assert_fields(
            &metadata,
            &serde_json::to_value(&case.expected).unwrap(),
            name,
        );
        assert_extras(&metadata, &case);
        if name == "vardae-invocacion-del-cielo.mp3" {
            let custom_field_count = metadata["extraMetadata"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|entry| {
                    entry[0]
                        .as_str()
                        .is_some_and(|key| key.contains("X-MAESTRO"))
                })
                .count();
            assert_eq!(custom_field_count, 1, "{name}: duplicate custom field");
        }
        assert_eq!(metadata["path"], path.to_str().unwrap());
        assert_eq!(metadata["fileName"], name);
        assert!(metadata["duration"].as_f64().unwrap() > 0.0, "{name}");
        assert_eq!(metadata["fileInfo"]["channels"], 2, "{name}");
        if case.artwork {
            let cover = metadata["coverPath"].as_str().unwrap();
            assert!(std::path::Path::new(cover).starts_with(library.0.join("cache")));
            assert_eq!(
                std::fs::read(cover).unwrap(),
                std::fs::read(fixtures().join("cover.png")).unwrap()
            );
        }
    }
}

#[test]
fn cover_cache_write_failure_retains_metadata_and_can_retry() {
    let library = Library::new();
    let mut engine = Engine::new();
    let case = cases()
        .into_iter()
        .find(|case| case.artwork && case.writable)
        .unwrap();
    let path = library.copy(&case.file);
    let original = engine.request("read_file", library.params(&path));
    let cache = library.0.join("cache");
    // A file occupying the cache directory blocks writes on every platform.
    std::fs::remove_dir_all(&cache).unwrap();
    std::fs::write(&cache, b"blocked").unwrap();
    let params = json!({"paths": [path], "coverArtCacheDir": cache});
    let failed = engine.exchange("read_files", params.clone());
    let item = failed
        .iter()
        .find(|message| message["event"] == "item")
        .expect("cache failures must retain readable audio metadata");
    assert_eq!(item["data"]["metadata"]["contentHash"], original["contentHash"]);
    assert!(item["data"]["metadata"]["coverPath"].is_null());
    assert_eq!(item["data"]["metadata"]["coverError"]["path"], original["coverPath"]);
    assert!(item["data"]["metadata"]["coverError"]["message"].is_string());
    assert!(!failed.iter().any(|message| message["event"] == "item_error"));
    assert_eq!(failed.last().unwrap()["result"]["count"], 1);

    let mut write_params = library.params(&path);
    write_params["update"] = json!({"title": "Saved with blocked cache"});
    let written = engine.request("write_tags", write_params);
    assert_eq!(written["title"], "Saved with blocked cache");
    assert!(written["coverPath"].is_null());
    assert_eq!(written["coverError"]["path"], original["coverPath"]);

    std::fs::remove_file(&cache).unwrap();
    let retried = engine.exchange("read_files", params);
    let item = retried
        .iter()
        .find(|message| message["event"] == "item")
        .unwrap();
    assert_eq!(item["data"]["metadata"]["coverPath"], original["coverPath"]);
    assert!(item["data"]["metadata"]["coverError"].is_null());
    assert_eq!(
        std::fs::read(item["data"]["metadata"]["coverPath"].as_str().unwrap()).unwrap(),
        std::fs::read(fixtures().join("cover.png")).unwrap()
    );
}

#[test]
fn cover_cache_write_failure_uses_folder_art_until_retry_succeeds() {
    let library = Library::new();
    let mut engine = Engine::new();
    let case = cases().into_iter().find(|case| case.artwork).unwrap();
    let path = library.copy(&case.file);
    let original = engine.request("read_file", library.params(&path));
    let cached_cover = original["coverPath"].as_str().unwrap();
    let folder_cover = library.copy("cover.png");

    // A directory at the embedded cover destination makes writes fail on every platform.
    std::fs::remove_file(cached_cover).unwrap();
    std::fs::create_dir(cached_cover).unwrap();
    let params = json!({"paths": [path], "coverArtCacheDir": library.0.join("cache")});
    let failed = engine.exchange("read_files", params);
    let item = failed
        .iter()
        .find(|message| message["event"] == "item")
        .expect("cache failures must retain readable audio metadata");
    let metadata = &item["data"]["metadata"];
    assert_eq!(metadata["contentHash"], original["contentHash"]);
    assert_eq!(metadata["coverPath"], folder_cover.to_str().unwrap());
    assert_eq!(metadata["coverError"]["path"], cached_cover);
    assert!(metadata["coverError"]["message"].is_string());
    assert_eq!(
        std::fs::read(metadata["coverPath"].as_str().unwrap()).unwrap(),
        std::fs::read(fixtures().join("cover.png")).unwrap()
    );

    std::fs::remove_dir(cached_cover).unwrap();
    let retried = engine.request("read_file", library.params(&path));
    assert_eq!(retried["coverPath"], cached_cover);
    assert!(retried["coverError"].is_null());
    assert_eq!(
        std::fs::read(cached_cover).unwrap(),
        std::fs::read(fixtures().join("cover.png")).unwrap()
    );
}

#[test]
fn rereads_replace_truncated_cached_covers() {
    let library = Library::new();
    let mut engine = Engine::new();
    let case = cases().into_iter().find(|case| case.artwork).unwrap();
    let path = library.copy(&case.file);
    let original = engine.request("read_file", library.params(&path));
    let cover = original["coverPath"].as_str().unwrap();
    std::fs::write(cover, b"partial").unwrap();
    engine.request("read_file", library.params(&path));
    assert_eq!(
        std::fs::read(cover).unwrap(),
        std::fs::read(fixtures().join("cover.png")).unwrap()
    );
}

#[test]
fn edits_and_clears_tags_without_losing_unrelated_metadata_or_artwork() {
    let library = Library::new();
    let mut engine = Engine::new();
    for case in cases().into_iter().filter(|case| case.writable) {
        let name = case.file.as_str();
        let path = library.copy(name);
        let original = engine.request("read_file", library.params(&path));
        let mut params = library.params(&path);
        params["update"] = json!({"title": "Gökotta", "energy": "9", "comment": "New comment", "lyrics": "New lyrics"});
        let written = engine.request("write_tags", params.clone());
        assert_fields(&written, &params["update"], name);
        // A fresh process must see persisted tags, not an in-memory update.
        let reread = Engine::new().request("read_file", library.params(&path));
        assert_fields(&reread, &params["update"], name);
        for key in [
            "artist",
            "albumTitle",
            "albumArtist",
            "genre",
            "track",
            "bpm",
            "musicalKey",
            "catalogNumber",
            "label",
            "year",
            "date",
            "duration",
            "coverPath",
        ] {
            assert_eq!(reread[key], original[key], "{name}: preserved {key}");
        }
        assert_extras(&reread, &case);
        if let Some(marker) = &case.binary_marker {
            assert!(
                std::fs::read(&path)
                    .unwrap()
                    .windows(marker.len())
                    .any(|bytes| bytes == marker.as_bytes()),
                "{name}: opaque payload preserved"
            );
        }
        if ["mp3", "wav", "aiff"].iter().any(|ext| name.ends_with(ext)) {
            assert!(
                std::fs::read(&path)
                    .unwrap()
                    .windows(9)
                    .any(|bytes| bytes == b"\x00\x01opaque\xff"),
                "{name}: private ID3 frame preserved"
            );
        }
        params["update"] = json!({"energy": null, "comment": null, "lyrics": null});
        engine.request("write_tags", params.clone());
        let cleared = Engine::new().request("read_file", library.params(&path));
        assert_fields(&cleared, &params["update"], name);
        assert_extras(&cleared, &case);
        assert_eq!(cleared["title"], "Gökotta");
        // Omitted fields do not trigger a rewrite.
        let bytes = std::fs::read(&path).unwrap();
        params["update"] = json!({});
        engine.request("write_tags", params);
        assert_eq!(std::fs::read(&path).unwrap(), bytes, "{name}: empty update");
    }
}

#[test]
fn clearing_legacy_aliases_does_not_resurrect_old_values() {
    let library = Library::new();
    let mut engine = Engine::new();
    for case in cases()
        .into_iter()
        .filter(|case| case.alias_field.is_some())
    {
        let name = case.file.as_str();
        let path = library.copy(name);
        let field = case.alias_field.unwrap().name();
        let mut params = library.params(&path);
        let replacement = if field == "bpm" {
            json!(132.25)
        } else {
            json!("updated value")
        };
        for value in [replacement, Value::Null] {
            params["update"] = json!({field: value});
            engine.request("write_tags", params.clone());
            let metadata = Engine::new().request("read_file", library.params(&path));
            assert_eq!(metadata[field], value, "{name}: {metadata}");
        }
    }
}

#[test]
fn creates_primary_tags_on_untagged_files() {
    let library = Library::new();
    let mut engine = Engine::new();
    for case in cases().into_iter().filter(|case| case.create_tag) {
        let name = case.file.as_str();
        let path = library.copy(name);
        let mut params = library.params(&path);
        params["update"] = json!({"title": "El sueño", "energy": "8"});
        let result = engine.request("write_tags", params.clone());
        assert_fields(&result, &params["update"], name);
        assert_fields(
            &Engine::new().request("read_file", library.params(&path)),
            &params["update"],
            name,
        );
    }
}

#[test]
fn streams_successes_and_parse_errors_then_accepts_another_request() {
    let library = Library::new();
    let good = library.copy("vardae-invocacion-del-cielo.flac");
    let bad = library.0.join("truncated.flac");
    std::fs::write(&bad, b"fLaC\x80\x00\x00\x22").unwrap();
    let mut engine = Engine::new();
    let messages = engine.exchange(
        "read_files",
        json!({"paths": [good, &bad], "coverArtCacheDir": library.0.join("cache")}),
    );
    assert_eq!(messages[0]["event"], "started");
    let items: Vec<_> = messages.iter().filter(|m| m["event"] == "item").collect();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["data"]["metadata"]["energy"], "7");
    let errors: Vec<_> = messages
        .iter()
        .filter(|m| m["event"] == "item_error")
        .collect();
    assert_eq!(errors.len(), 1);
    assert_eq!(errors[0]["data"]["code"], "PARSE_FAILED");
    let message = errors[0]["data"]["error"].as_str().unwrap();
    assert!(
        message.starts_with("Failed to read file metadata: failed to parse Flac file: "),
        "missing parse-error detail: {message}"
    );
    assert_eq!(
        messages.last().unwrap()["result"],
        json!({"count": 1, "total": 2})
    );
    let mut params = library.params(&bad);
    params["update"] = json!({"title": "Unrelated title edit"});
    let responses = engine.exchange("write_tags", params);
    let response = responses.last().unwrap();
    assert_eq!(response["ok"], false);
    let message = response["error"]["message"].as_str().unwrap();
    assert!(
        message.starts_with("Failed to read file: failed to parse Flac file: "),
        "missing write-time parse-error detail: {message}"
    );
    assert_eq!(engine.request("ping", json!({}))["protocolVersion"], 1);
}

#[test]
fn falls_back_to_folder_art_and_filename_without_tags() {
    let library = Library::new();
    let path = library.copy("spunoff-el-sueno-untagged.mp3");
    let cover = library.copy("cover.png");
    let result = Engine::new().request("read_file", library.params(&path));
    assert_eq!(result["title"], "spunoff-el-sueno-untagged.mp3");
    assert_eq!(result["coverPath"], cover.to_str().unwrap());
}

#[test]
fn writes_numeric_fields_dates_and_renames_then_rejects_invalid_bpm_without_writing() {
    let library = Library::new();
    let mut engine = Engine::new();
    let path = library.copy("vardae-invocacion-del-cielo.flac");
    let mut params = library.params(&path);
    params["update"] = json!({"track": 12, "bpm": 128.125, "date": "2025-03-04", "artist": " Fréquence Polaire ", "fileName": "frequence-polaire-gokotta.flac"});
    let result = engine.request("write_tags", params);
    assert!(!path.exists());
    let renamed = library.0.join("frequence-polaire-gokotta.flac");
    assert_eq!(result["path"], renamed.to_str().unwrap());
    let reread = Engine::new().request("read_file", library.params(&renamed));
    assert_fields(
        &reread,
        &json!({"track": 12, "bpm": 128.125, "date": "2025-03-04", "artist": "Fréquence Polaire"}),
        "renamed FLAC",
    );
    let bytes = std::fs::read(&renamed).unwrap();
    let mut params = library.params(&renamed);
    params["update"] = json!({"title": "Must not persist", "bpm": -1});
    let messages = engine.exchange("write_tags", params.clone());
    assert_eq!(messages.last().unwrap()["ok"], false);
    assert_eq!(std::fs::read(&renamed).unwrap(), bytes);
    params["update"] = json!({"track": null, "bpm": null, "date": null, "artist": "   "});
    let cleared = engine.request("write_tags", params);
    assert_fields(
        &cleared,
        &json!({"track": null, "bpm": null, "date": null, "artist": null}),
        "cleared FLAC",
    );
}

#[test]
fn mp4_tempo_edits_replace_native_integer_atoms_and_clear_persistently() {
    let library = Library::new();
    let path = library.copy("vardae-invocacion-del-cielo.m4a");
    for update in [
        json!({"bpm": null}),
        json!({"bpm": 131.125}),
        json!({"bpm": null}),
    ] {
        let mut params = library.params(&path);
        params["update"] = update.clone();
        Engine::new().request("write_tags", params);
        let actual = Engine::new().request("read_file", library.params(&path));
        assert_fields(&actual, &update, "MP4 tempo");
    }
}

#[test]
fn edits_preserve_the_secondary_id3v1_tag() {
    let library = Library::new();
    let path = library.copy("id3-priority.mp3");
    let bytes = std::fs::read(&path).unwrap();
    let footer = &bytes[bytes.len() - 128..];
    assert_eq!(&footer[..3], b"TAG");
    for update in [
        json!({"title": "Invocación Del Cielo"}),
        json!({"comment": null}),
    ] {
        let mut params = library.params(&path);
        params["update"] = update.clone();
        Engine::new().request("write_tags", params);
        let actual = Engine::new().request("read_file", library.params(&path));
        assert_fields(&actual, &update, "ID3v2 edit");
        let edited = std::fs::read(&path).unwrap();
        assert_eq!(&edited[edited.len() - 128..], footer);
    }
}

#[test]
fn fractional_id3_tempo_keeps_the_standard_integer_frame() {
    use lofty::{file::TaggedFileExt, tag::ItemKey};
    let library = Library::new();
    for name in [
        "vardae-invocacion-del-cielo.mp3",
        "vardae-invocacion-del-cielo.wav",
        "vardae-invocacion-del-cielo.aiff",
    ] {
        let path = library.copy(name);
        let mut params = library.params(&path);
        params["update"] = json!({"bpm": 132.25});
        Engine::new().request("write_tags", params);
        let actual = Engine::new().request("read_file", library.params(&path));
        assert_eq!(actual["bpm"], 132.25, "{name}");
        let native = lofty::read_from_path(&path).unwrap();
        assert_eq!(
            native
                .primary_tag()
                .unwrap()
                .get_string(ItemKey::IntegerBpm),
            Some("132"),
            "{name}: standard TBPM"
        );
    }
}

#[test]
fn unrelated_mp4_edits_preserve_every_value_in_mixed_native_atoms() {
    use lofty::{
        config::ParseOptions,
        file::AudioFile,
        mp4::{AtomIdent, Mp4File},
    };
    fn read(path: &std::path::Path) -> Mp4File {
        Mp4File::read_from(&mut std::fs::File::open(path).unwrap(), ParseOptions::new()).unwrap()
    }
    let library = Library::new();
    let path = library.copy("mixed-data.m4a");
    let original = read(&path);
    let atoms: Vec<_> = original
        .ilst()
        .unwrap()
        .into_iter()
        .filter(|atom| {
            matches!(atom.ident(), AtomIdent::Freeform { mean, .. } if mean == "org.example")
                || atom.ident() == &AtomIdent::Fourcc(*b"covr")
        })
        .collect();
    assert_eq!(atoms.len(), 7);
    for atom in &atoms {
        assert_eq!(atom.data().count(), 2);
    }
    for update in [
        json!({"title": "Gökotta"}),
        json!({"energy": "8"}),
        json!({"comment": null}),
        json!({"bpm": null}),
    ] {
        let mut params = library.params(&path);
        params["update"] = update.clone();
        Engine::new().request("write_tags", params);
        let edited = read(&path);
        for atom in &atoms {
            let actual: Vec<_> = edited
                .ilst()
                .unwrap()
                .into_iter()
                .filter(|candidate| candidate.ident() == atom.ident())
                .flat_map(|atom| atom.data())
                .collect();
            let expected: Vec<_> = atom.data().collect();
            assert!(
                actual == expected,
                "{:?} lost native MP4 data during {update}",
                atom.ident()
            );
        }
    }
}

#[test]
fn year_edits_preserve_month_and_day_and_clear_recording_dates() {
    let library = Library::new();
    let path = library.copy("multiple.flac");
    let mut params = library.params(&path);
    params["update"] = json!({"year": 2026});
    Engine::new().request("write_tags", params.clone());
    let actual = Engine::new().request("read_file", library.params(&path));
    assert_eq!(actual["date"], "2026-02-03");
    params["update"] = json!({"year": null});
    Engine::new().request("write_tags", params);
    let actual = Engine::new().request("read_file", library.params(&path));
    assert!(actual["date"].is_null());
    assert!(actual["year"].is_null());
}

#[test]
fn ape_year_edits_and_clears_preserve_the_year_field() {
    let library = Library::new();
    let path = library.copy("year.wv");
    for year in [json!(2026), Value::Null] {
        let mut params = library.params(&path);
        params["update"] = json!({"year": year});
        Engine::new().request("write_tags", params);
        let actual = Engine::new().request("read_file", library.params(&path));
        assert_eq!(actual["year"], year);
        assert!(actual["date"].is_null());
    }
}

#[test]
fn label_edits_and_clears_replace_the_formats_publisher_mapping() {
    let library = Library::new();
    for name in [
        "vardae-invocacion-del-cielo.mp3",
        "vardae-invocacion-del-cielo.wv",
        "vardae-invocacion-del-cielo.flac",
    ] {
        let path = library.copy(name);
        for update in [json!({"label": "Butter Side Up"}), json!({"label": null})] {
            let mut params = library.params(&path);
            params["update"] = update.clone();
            Engine::new().request("write_tags", params);
            let actual = Engine::new().request("read_file", library.params(&path));
            assert_fields(&actual, &update, name);
        }
    }
}

#[test]
fn clearing_riff_aliases_does_not_resurrect_secondary_values() {
    use lofty::{
        config::{ParseOptions, WriteOptions},
        file::AudioFile,
        iff::wav::WavFile,
        tag::TagExt,
    };

    let library = Library::new();
    for field in ["bpm", "musicalKey"] {
        let path = library.copy("riff-aliases.wav");
        let mut source = std::fs::File::open(&path).unwrap();
        let wav = WavFile::read_from(&mut source, ParseOptions::new()).unwrap();
        let mut riff = wav.riff_info().cloned().unwrap();
        riff.insert("INAM".into(), "Original title".into());
        riff.save_to_path(&path, WriteOptions::new().remove_others(false))
            .unwrap();
        let mut params = library.params(&path);
        let replacement = if field == "bpm" {
            json!(130.5)
        } else {
            json!("Bm")
        };
        for value in [Value::Null, replacement, Value::Null] {
            params["update"] = json!({field: value, "title": "Gökotta", "artist": "SpunOff"});
            Engine::new().request("write_tags", params.clone());
            let bytes = std::fs::read(&path).unwrap();
            assert_eq!(
                u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize + 8,
                bytes.len()
            );
            let actual = Engine::new().request("read_file", library.params(&path));
            assert_eq!(actual[field], value, "{field}: {actual}");
            assert_eq!(actual["title"], "Gökotta");
            assert_eq!(actual["artist"], "SpunOff");
            assert!(actual["extraMetadata"]
                .as_array()
                .unwrap()
                .contains(&json!(["Custom: XTRA", "keep me"])));
        }
    }
}

#[test]
fn editing_mp4_text_retains_opaque_values_but_clearing_removes_the_atom() {
    use lofty::{
        config::ParseOptions,
        file::AudioFile,
        mp4::{AtomData, AtomIdent, Mp4File},
    };
    let library = Library::new();
    for (fixture, count) in [
        ("editable-mixed.m4a", 2),
        ("editable-alias.m4a", 2),
        ("editable-aliases.m4a", 4),
    ] {
        let path = library.copy(fixture);
        let mut title_edit = library.params(&path);
        title_edit["update"] = json!({"title": "Gökotta"});
        Engine::new().request("write_tags", title_edit);
        let before = Mp4File::read_from(
            &mut std::fs::File::open(&path).unwrap(),
            ParseOptions::new(),
        )
        .unwrap();
        assert_eq!(
            before
                .ilst()
                .unwrap()
                .into_iter()
                .flat_map(|atom| atom.data())
                .filter(
                    |data| matches!(data, AtomData::Unknown { data, .. } if data == b"keep-energy")
                )
                .count(),
            count
        );
        let ident = AtomIdent::Freeform {
            mean: "com.apple.iTunes".into(),
            name: "ENERGY".into(),
        };
        for value in [json!("7"), json!("8"), json!("9"), Value::Null] {
            let mut params = library.params(&path);
            params["update"] = json!({"energy": value});
            Engine::new().request("write_tags", params);
            let actual = Engine::new().request("read_file", library.params(&path));
            assert_eq!(actual["energy"], value);
            let native = Mp4File::read_from(
                &mut std::fs::File::open(&path).unwrap(),
                ParseOptions::new(),
            )
            .unwrap();
            let atoms: Vec<_> = native
                .ilst()
                .unwrap()
                .into_iter()
                .filter(|atom| atom.ident() == &ident)
                .collect();
            if value.is_null() {
                assert!(atoms.is_empty());
            } else {
                let opaque = atoms
                .iter()
                .flat_map(|atom| atom.data())
                .filter(
                    |data| matches!(data, AtomData::Unknown { data, .. } if data == b"keep-energy"),
                )
                .count();
                assert_eq!(opaque, count, "editing ENERGY preserves every opaque entry");
            }
        }
    }
}

#[test]
fn growing_and_shrinking_iff_tags_keeps_container_sizes_valid() {
    let library = Library::new();
    for (name, big) in [
        ("spunoff-el-sueno-untagged.wav", false),
        ("spunoff-el-sueno-untagged.aiff", true),
    ] {
        let path = library.copy(name);
        #[cfg(unix)]
        let original = std::fs::metadata(&path).unwrap();
        for update in [
            json!({"title": "Gökotta"}),
            json!({"artist": "SpunOff", "bpm": 130.5, "lyrics": "Words".repeat(10_000)}),
            json!({"artist": null, "bpm": null, "lyrics": null}),
        ] {
            let mut params = library.params(&path);
            params["update"] = update.clone();
            Engine::new().request("write_tags", params);
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                let current = std::fs::metadata(&path).unwrap();
                assert_eq!(current.dev(), original.dev(), "{name}: device");
                assert_eq!(current.ino(), original.ino(), "{name}: inode");
            }
            let bytes = std::fs::read(&path).unwrap();
            let size_bytes = bytes[4..8].try_into().unwrap();
            let size = if big {
                u32::from_be_bytes(size_bytes)
            } else {
                u32::from_le_bytes(size_bytes)
            };
            assert_eq!(size as usize + 8, bytes.len(), "{name}: container size");
            let actual = Engine::new().request("read_file", library.params(&path));
            assert_fields(&actual, &update, name);
            assert_eq!(actual["title"], "Gökotta");
        }
    }
}

#[test]
fn writes_iff_tags_through_a_relative_basename_path() {
    let temporary = tempfile::Builder::new()
        .prefix("maestro-relative-")
        .suffix(".wav")
        .tempfile_in(".")
        .unwrap()
        .into_temp_path();
    std::fs::copy(fixtures().join("spunoff-el-sueno-untagged.wav"), &temporary).unwrap();
    let relative = std::path::PathBuf::from(temporary.file_name().unwrap());
    let cache = tempfile::tempdir().unwrap();
    let mut params = json!({"path": relative, "coverArtCacheDir": cache.path()});
    params["update"] = json!({"title": "Gökotta"});

    let actual = Engine::new().request("write_tags", params);

    assert_eq!(actual["title"], "Gökotta");
}

#[cfg(unix)]
#[test]
fn writes_iff_tags_through_a_symlink_without_replacing_it() {
    use std::os::unix::fs::symlink;

    let library = Library::new();
    let target = library.copy("spunoff-el-sueno-untagged.wav");
    let link = library.0.join("linked.wav");
    symlink(&target, &link).unwrap();
    let mut params = library.params(&link);
    params["update"] = json!({"title": "Gökotta"});

    Engine::new().request("write_tags", params);

    assert!(std::fs::symlink_metadata(&link)
        .unwrap()
        .file_type()
        .is_symlink());
    let actual = Engine::new().request("read_file", library.params(&target));
    assert_eq!(actual["title"], "Gökotta");
}

#[test]
fn id3_custom_key_alias_precedence_survives_unrelated_edits() {
    let library = Library::new();
    let path = library.copy("ordered-key-aliases.mp3");
    let original = Engine::new().request("read_file", library.params(&path));
    assert_eq!(original["musicalKey"], "Am");
    for update in [
        json!({"artist": "Changed artist"}),
        json!({"energy": "9"}),
        json!({"comment": null}),
    ] {
        let mut params = library.params(&path);
        params["update"] = update;
        let actual = Engine::new().request("write_tags", params);
        assert_eq!(actual["musicalKey"], "Am");
        let reread = Engine::new().request("read_file", library.params(&path));
        assert_eq!(reread["musicalKey"], "Am");
    }
}

#[test]
fn id3_custom_frame_names_stay_independent_of_standard_fields() {
    use lofty::{config::ParseOptions, file::AudioFile, id3::v2::Frame, mpeg::MpegFile};
    fn custom(path: &std::path::Path) -> Vec<(String, String, String)> {
        let mut file = std::fs::File::open(path).unwrap();
        let native = MpegFile::read_from(&mut file, ParseOptions::new()).unwrap();
        let mut fields: Vec<_> = native
            .id3v2()
            .unwrap()
            .into_iter()
            .filter_map(|frame| match frame {
                Frame::UserText(text) if text.description.len() == 4 => Some((
                    "TXXX".into(),
                    text.description.to_string(),
                    text.content.to_string(),
                )),
                Frame::UserUrl(url) if url.description.len() == 4 => Some((
                    "WXXX".into(),
                    url.description.to_string(),
                    url.content.to_string(),
                )),
                _ => None,
            })
            .collect();
        fields.sort();
        fields
    }
    let library = Library::new();
    let path = library.copy("custom-frame-names.mp3");
    let original = custom(&path);
    assert_eq!(original.len(), 3);
    for update in [
        json!({"artist": "Changed artist"}),
        json!({"energy": "9"}),
        json!({"comment": null}),
        json!({"title": "Changed title"}),
    ] {
        let mut params = library.params(&path);
        params["update"] = update.clone();
        let actual = Engine::new().request("write_tags", params);
        assert_fields(&actual, &update, "custom frame names");
        assert_eq!(
            &actual["title"],
            update
                .get("title")
                .unwrap_or(&json!("Invocación Del Cielo"))
        );
        assert_eq!(actual["musicalKey"], "Am");
        assert_eq!(custom(&path), original);
    }
    for value in [json!("Dm"), Value::Null] {
        let mut params = library.params(&path);
        params["update"] = json!({"musicalKey": value});
        Engine::new().request("write_tags", params);
        let actual = Engine::new().request("read_file", library.params(&path));
        assert_eq!(actual["musicalKey"], value);
        let expected: Vec<_> = original
            .iter()
            .filter(|(_, name, _)| name != "TKEY")
            .cloned()
            .collect();
        assert_eq!(custom(&path), expected);
    }
}

#[test]
fn unrelated_edits_preserve_native_id3_ratings() {
    use lofty::{
        config::ParseOptions,
        file::AudioFile,
        id3::v2::Frame,
        iff::{aiff::AiffFile, wav::WavFile},
        mpeg::MpegFile,
    };
    fn ratings(path: &std::path::Path) -> Vec<(String, u8, u64)> {
        let mut file = std::fs::File::open(path).unwrap();
        let options = ParseOptions::new();
        let native = match path.extension().unwrap().to_str().unwrap() {
            "mp3" => MpegFile::read_from(&mut file, options)
                .unwrap()
                .id3v2()
                .unwrap()
                .clone(),
            "wav" => WavFile::read_from(&mut file, options)
                .unwrap()
                .id3v2()
                .unwrap()
                .clone(),
            "aiff" => AiffFile::read_from(&mut file, options)
                .unwrap()
                .id3v2()
                .unwrap()
                .clone(),
            _ => unreachable!(),
        };
        let mut values: Vec<_> = native
            .into_iter()
            .filter_map(|frame| match frame {
                Frame::Popularimeter(rating) => {
                    Some((rating.email.into_owned(), rating.rating, rating.counter))
                }
                _ => None,
            })
            .collect();
        values.sort();
        values
    }
    let library = Library::new();
    for name in ["id3-ratings.mp3", "id3-ratings.wav", "id3-ratings.aiff"] {
        let path = library.copy(name);
        let original = ratings(&path);
        assert_eq!(
            original,
            vec![
                ("best@example.com".into(), 255, 4294967297),
                ("listener@example.com".into(), 80, 7),
                ("unknown@example.com".into(), 0, 0),
            ]
        );
        for update in [
            json!({"title": "Unrelated title edit"}),
            json!({"energy": "9"}),
            json!({"comment": null}),
        ] {
            let mut params = library.params(&path);
            params["update"] = update.clone();
            Engine::new().request("write_tags", params);
            assert_eq!(ratings(&path), original, "{name}: ratings after {update}");
            let actual = Engine::new().request("read_file", library.params(&path));
            assert_fields(&actual, &update, name);
        }
    }
}

#[test]
fn secondary_ape_publisher_does_not_override_a_cleared_primary_label() {
    use lofty::{config::ParseOptions, file::AudioFile, mpeg::MpegFile};
    let library = Library::new();
    let path = library.copy("secondary-publisher.mp3");
    let original = Engine::new().request("read_file", library.params(&path));
    assert_eq!(original["label"], "Blue Night Jungle");
    for value in [Value::Null, json!("Replacement label"), Value::Null] {
        let mut params = library.params(&path);
        params["update"] = json!({"label": value});
        let saved = Engine::new().request("write_tags", params);
        assert_eq!(saved["label"], value);
        let actual = Engine::new().request("read_file", library.params(&path));
        assert_eq!(actual["label"], value);
        let mut file = std::fs::File::open(&path).unwrap();
        let native = MpegFile::read_from(&mut file, ParseOptions::new()).unwrap();
        assert_eq!(
            native
                .ape()
                .unwrap()
                .get("Publisher")
                .unwrap()
                .value()
                .text(),
            Some("Secondary label")
        );
    }
}

#[test]
fn unrelated_edits_preserve_native_vorbis_ratings() {
    use lofty::{
        config::ParseOptions,
        file::AudioFile,
        flac::FlacFile,
        ogg::{OpusFile, VorbisFile},
    };
    fn ratings(path: &std::path::Path) -> Vec<(String, String)> {
        let mut file = std::fs::File::open(path).unwrap();
        let options = ParseOptions::new();
        let native = match path.extension().unwrap().to_str().unwrap() {
            "flac" => FlacFile::read_from(&mut file, options)
                .unwrap()
                .vorbis_comments()
                .unwrap()
                .clone(),
            "ogg" => VorbisFile::read_from(&mut file, options)
                .unwrap()
                .vorbis_comments()
                .clone(),
            "opus" => OpusFile::read_from(&mut file, options)
                .unwrap()
                .vorbis_comments()
                .clone(),
            _ => unreachable!(),
        };
        native
            .items()
            .filter(|(name, _)| {
                name.split(':')
                    .next()
                    .unwrap()
                    .eq_ignore_ascii_case("RATING")
            })
            .map(|(name, value)| (name.to_owned(), value.to_owned()))
            .collect()
    }
    let library = Library::new();
    for name in ["ratings.flac", "ratings.ogg", "ratings.opus"] {
        let path = library.copy(name);
        let original = ratings(&path);
        assert_eq!(original.len(), 3, "{name}: fixture ratings");
        for update in [
            json!({"title": "Unrelated title edit"}),
            json!({"energy": "9"}),
            json!({"energy": null}),
            json!({"comment": null}),
        ] {
            let mut params = library.params(&path);
            params["update"] = update.clone();
            Engine::new().request("write_tags", params);
            assert_eq!(ratings(&path), original, "{name}: ratings after {update}");
            let actual = Engine::new().request("read_file", library.params(&path));
            assert_fields(&actual, &update, name);
        }
    }
}

#[test]
fn ape_text_values_survive_reads_unrelated_edits_and_replacement() {
    let library = Library::new();
    let path = library.copy("multiple-artists.wv");
    let expected = json!({
        "artist": "Alice\u{0}Bob", "albumArtist": "Carol\u{0}Dave",
        "genre": "Techno\u{0}Ambient", "title": "First title\u{0}Second title",
        "albumTitle": "First album\u{0}Second album"
    });
    let original = Engine::new().request("read_file", library.params(&path));
    assert_fields(&original, &expected, "APE text before editing");
    for update in [json!({"energy": "9"}), json!({"comment": null})] {
        let mut params = library.params(&path);
        params["update"] = update;
        Engine::new().request("write_tags", params);
        let actual = Engine::new().request("read_file", library.params(&path));
        assert_fields(&actual, &expected, "APE text after unrelated edit");
    }
    for update in [
        json!({"artist": "Eve", "albumArtist": "Frank", "genre": "House",
               "title": "Replacement title", "albumTitle": "Replacement album"}),
        json!({"artist": null, "albumArtist": null, "genre": null, "albumTitle": null}),
    ] {
        let mut params = library.params(&path);
        params["update"] = update.clone();
        Engine::new().request("write_tags", params);
        let actual = Engine::new().request("read_file", library.params(&path));
        assert_fields(&actual, &update, "APE text replacement or clear");
    }
}
