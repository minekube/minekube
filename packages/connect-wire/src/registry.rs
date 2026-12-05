//! The registry's types: what connectors and relays exchange with the registry on Cloudflare. Generated at
//! build time from `registry.schema.json`, which `packages/network/scripts/registry-schema.ts` writes from
//! the Effect Schemas in `packages/network/src/Registry.ts`. Change them there, never here.

typify::import_types!(schema = "registry.schema.json", derives = [PartialEq]);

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

        let instances: Instances = serde_json::from_value(serde_json::json!([{
                "id": ID, "labels": {}, "online": true, "load": {"ready": true, "players": 0, "maxPlayers": 0},
                "relay": "http://127.0.0.1:3340/", "addrs": []
        }]))
        .unwrap();
        assert_eq!((instances[0].id.as_str(), instances[0].relay.as_deref()), (ID, Some("http://127.0.0.1:3340/")));
    }

    #[test]
    fn writes_tagged_messages() {
        let welcome = serde_json::to_value(FromRegistry::Welcome {
            network: "dev".parse().unwrap(),
        })
        .unwrap();
        assert_eq!(welcome, serde_json::json!({"_tag": "Welcome", "network": "dev"}));
    }

    #[test]
    fn rejects_what_the_schema_rejects() {
        assert!(serde_json::from_str::<InstanceId>("\"not-a-key\"").is_err());
        assert!(serde_json::from_str::<NetworkName>("\"Has Spaces\"").is_err());
        assert!(serde_json::from_str::<FromRegistry>(r#"{"_tag":"Nope"}"#).is_err());
    }
}
