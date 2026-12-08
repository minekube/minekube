//! The registry's types: what connectors and relays exchange with the Minekube API on Cloudflare. Generated at
//! build time from `registry.schema.json`, which `packages/platform/network/scripts/registry-schema.ts` writes from
//! the Effect Schemas in `packages/platform/network/src/Registry.ts`. Change them there, never here.

// A bundle's platform version is a plain string here: it only decides a warning (`other_version` in the connector),
// so a version a later API allows must never make the whole bundle list unreadable.
typify::import_types!(schema = "registry.schema.json", derives = [PartialEq], replace = { PlatformVersion = String, Unavailable = String });

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "a1e02b6787529ba7423955291e3e8385450d2900e923d565e100be5f8e1ea7d7";

    #[test]
    fn reads_what_effect_writes() {
        let hello: FromConnector = serde_json::from_value(serde_json::json!({
            "_tag": "Hello", "labels": {"stage": "lobby"}, "platform": "paper", "version": "1.21.11",
            "load": {"ready": true, "players": 2, "maxPlayers": 20}, "addrs": ["127.0.0.1:4000"]
        }))
        .unwrap();
        let FromConnector::Hello { labels, load, relay, .. } = hello else {
            panic!("not a Hello")
        };
        assert_eq!(labels.get("stage").map(String::as_str), Some("lobby"));
        assert_eq!(load.max_players, 20);
        assert_eq!(relay, None);

        let instances: InstanceList = serde_json::from_value(serde_json::json!([{
                "id": ID, "labels": {}, "online": true, "load": {"ready": true, "players": 0, "maxPlayers": 0},
                "relay": "http://127.0.0.1:3340/", "addrs": []
        }]))
        .unwrap();
        assert_eq!((instances[0].id.as_str(), instances[0].relay.as_deref()), (ID, Some("http://127.0.0.1:3340/")));
    }

    #[test]
    fn reads_bundles_whatever_version_they_name() {
        // The API may come to allow versions this connector's pattern would not: a version is for a warning,
        // never a reason to refuse the network's bundles.
        let digest = "0".repeat(64);
        let bundles: FromRegistry = serde_json::from_value(serde_json::json!({
            "_tag": "Bundles",
            "bundles": [
                {"name": "arena", "platform": "paper", "digest": digest, "version": "26.3"},
                {"name": "lobby", "platform": "paper", "digest": digest, "version": "a version from a later registry"},
                {"name": "hub", "platform": "paper", "digest": digest}
            ]
        }))
        .unwrap();
        let FromRegistry::Bundles { bundles } = bundles else { panic!("not Bundles") };
        let versions: Vec<Option<String>> = bundles
            .iter()
            .map(|bundle| bundle.version.as_ref().map(|version| version.to_string()))
            .collect();
        assert_eq!(versions, [Some("26.3".into()), Some("a version from a later registry".into()), None]);
    }

    #[test]
    fn writes_tagged_messages() {
        let welcome = serde_json::to_value(FromRegistry::Welcome {
            network: "dev".parse().unwrap(),
            labels: None,
        })
        .unwrap();
        assert_eq!(welcome, serde_json::json!({"_tag": "Welcome", "network": "dev"}));
        let granted: FromRegistry = serde_json::from_value(serde_json::json!({"_tag": "Welcome", "network": "dev", "labels": {"game": "parkour"}})).unwrap();
        let FromRegistry::Welcome { labels: Some(labels), .. } = granted else {
            panic!("no granted labels")
        };
        assert_eq!(labels.get("game").map(String::as_str), Some("parkour"));
    }

    #[test]
    fn reads_self_with_any_input() {
        let message: FromRegistry = serde_json::from_value(serde_json::json!({
            "_tag": "Self", "name": "round-7", "generation": 3, "definition": "bedwars", "input": {"map": "castle", "teams": [2, 2]}
        }))
        .unwrap();
        let FromRegistry::Self_ {
            name,
            generation,
            definition,
            input,
        } = message
        else {
            panic!("not Self")
        };
        assert_eq!((name.as_str(), generation, definition.as_deref()), ("round-7", 3, Some("bedwars")));
        assert_eq!(input, Some(serde_json::json!({"map": "castle", "teams": [2, 2]})));
        // A kind without input, and a fixed instance without a kind.
        let bare: FromRegistry = serde_json::from_value(serde_json::json!({"_tag": "Self", "name": "lobby", "generation": 1})).unwrap();
        assert!(matches!(
            bare,
            FromRegistry::Self_ {
                definition: None,
                input: None,
                ..
            }
        ));
    }

    #[test]
    fn writes_the_bundles_a_report_names_only_when_there_are_some() {
        let load = Load {
            ready: true,
            players: 0,
            max_players: 0,
        };
        let digest = "ab".repeat(32);
        let report = serde_json::to_value(FromConnector::Report {
            load: load.clone(),
            relay: None,
            addrs: vec![],
            bundles: vec![digest.parse().unwrap()],
        })
        .unwrap();
        assert_eq!(report["bundles"], serde_json::json!([digest]));
        let none = serde_json::to_value(FromConnector::Report {
            load,
            relay: None,
            addrs: vec![],
            bundles: vec![],
        })
        .unwrap();
        assert!(none.get("bundles").is_none(), "{none}");
        assert!("not a digest".parse::<BundleDigest>().is_err());
    }

    #[test]
    fn rejects_what_the_schema_rejects() {
        assert!(serde_json::from_str::<InstanceId>("\"not-a-key\"").is_err());
        assert!(serde_json::from_str::<NetworkName>("\"Has Spaces\"").is_err());
        assert!(serde_json::from_str::<FromRegistry>(r#"{"_tag":"Nope"}"#).is_err());
    }
}
