import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


spec = importlib.util.spec_from_file_location(
    "review_plan", Path(__file__).with_name("review-sharing-test-plan.py"))
review_plan = importlib.util.module_from_spec(spec)
spec.loader.exec_module(review_plan)


class ReviewTests(unittest.TestCase):
    def state(self):
        prefix = f"/subscriptions/{review_plan.SUBSCRIPTION}/resourceGroups/{review_plan.GROUP}/providers/"
        attributes = {
            "azurerm_container_app.this": {
                "id": prefix + "Microsoft.App/containerApps/sharing-server-test",
                "name": review_plan.APP,
                "resource_group_name": review_plan.GROUP,
                "tags": {"environment": "testing"},
                "secret": [
                    {"name": "oauth", "value": "OAUTH_SENTINEL"},
                    {"name": "session", "value": "SESSION_SENTINEL"},
                ],
                "template": [{
                    "min_replicas": 1,
                    "container": [{"env": [
                        {"name": "GITHUB_CLIENT_ID", "value": "CLIENT_SENTINEL"},
                        {"name": "GITHUB_CLIENT_SECRET", "secret_name": "oauth"},
                        {"name": "SESSION_SECRET", "secret_name": "session"},
                    ]}],
                }],
            },
            "azurerm_container_app_environment.this": {
                "id": prefix + "Microsoft.App/managedEnvironments/sharing-server-test-env",
                "name": review_plan.APP + "-env",
            },
            "azurerm_storage_account.this": {
                "id": prefix + "Microsoft.Storage/storageAccounts/sharings565o5zl",
                "name": "sharings565o5zl",
            },
            "azurerm_container_app_environment_managed_certificate.this[0]": {
                "id": prefix + "Microsoft.App/managedEnvironments/sharing-server-test-env/managedCertificates/sharing-cert",
                "name": "sharing-cert",
                "subject_name": review_plan.DOMAIN,
            },
            "null_resource.hostname_registration[0]": {
                "triggers": {"hostname": review_plan.DOMAIN},
            },
        }
        attributes["null_resource.cert_binding[0]"] = {"triggers": {
            "hostname": review_plan.DOMAIN,
            "app_id": attributes["azurerm_container_app.this"]["id"],
            "cert_id": attributes["azurerm_container_app_environment_managed_certificate.this[0]"]["id"],
        }}
        group = f"/subscriptions/{review_plan.SUBSCRIPTION}/resourceGroups/{review_plan.GROUP}"
        storage = attributes["azurerm_storage_account.this"]["id"]
        environment = attributes["azurerm_container_app_environment.this"]["id"]
        app = attributes["azurerm_container_app.this"]
        app["container_app_environment_id"] = environment
        attributes["azurerm_storage_account.this"]["resource_group_name"] = review_plan.GROUP
        attributes["azurerm_container_app_environment.this"]["resource_group_name"] = review_plan.GROUP
        attributes["azurerm_container_app_environment_managed_certificate.this[0]"][
            "container_app_environment_id"] = environment
        attributes["null_resource.hostname_registration[0]"]["triggers"]["app_id"] = app["id"]
        attributes["data.azurerm_resource_group.this"] = {"id": group, "name": review_plan.GROUP}
        attributes["random_string.storage_suffix"] = {"id": "s565o5zl", "result": "s565o5zl"}
        attributes["azurerm_storage_share.data"] = {
            "id": storage + "/fileServices/default/shares/sharing-data",
            "name": "sharing-data", "storage_account_id": storage,
        }
        attributes["azurerm_container_app_environment_storage.data"] = {
            "id": environment + "/storages/sharing-data", "name": "sharing-data",
            "container_app_environment_id": environment,
            "account_name": "sharings565o5zl", "share_name": "sharing-data",
        }
        resources = []
        for address in review_plan.ADDRESSES:
            mode = "data" if address.startswith("data.") else "managed"
            plain = address.removeprefix("data.").removesuffix("[0]")
            resource_type, name = plain.split(".")
            instance = {"attributes": attributes[address]}
            if address.endswith("[0]"):
                instance["index_key"] = 0
            resources.append({"mode": mode, "type": resource_type,
                              "name": name, "instances": [instance]})
        return {"resources": resources}

    def prepare(self, state):
        return review_plan.prepare(
            state, "ghcr.io/rajbos/copilot-sharing-server@sha256:" + "a" * 64,
            review_plan.SUBSCRIPTION)

    def plan(self, address, actions):
        return {
            "complete": True,
            "resource_changes": [{
                "address": address,
                "change": {
                    "actions": actions,
                    "before": {"secret": "PEER_SECRET_SENTINEL"},
                    "after": {"secret": "NEW_SECRET_SENTINEL"},
                },
            }],
            "output_changes": {"secret": "OUTPUT_SECRET_SENTINEL"},
        }

    def test_update_summary_contains_no_values(self):
        summary, stopped = review_plan.review(
            self.plan("azurerm_container_app.this", ["update"]))
        self.assertFalse(stopped)
        self.assertIn("Review only", summary)
        self.assertNotIn("SENTINEL", summary)

    def test_stop_conditions(self):
        for address, actions in [
            ("azurerm_storage_account.this", ["delete"]),
            ("azurerm_container_app.this", ["delete", "create"]),
            ("azurerm_container_app.this", ["create", "delete"]),
            ("azurerm_storage_share.data", ["create"]),
            ("null_resource.hostname_registration[0]", ["update"]),
            ("null_resource.cert_binding[0]", ["create"]),
            ("azurerm_container_app_environment_managed_certificate.this[0]", ["update"]),
        ]:
            with self.subTest(address=address, actions=actions):
                summary, stopped = review_plan.review(self.plan(address, actions))
                self.assertTrue(stopped)
                self.assertIn("STOP", summary)
                self.assertNotIn("SENTINEL", summary)

    def test_unknown_address_and_incomplete_plan_fail_closed(self):
        with self.assertRaises(review_plan.UnsafePlan):
            review_plan.review(self.plan("untrusted.SECRET_SENTINEL", ["update"]))
        with self.assertRaises(review_plan.UnsafePlan):
            review_plan.review({"resource_changes": []})

    def test_cli_failure_does_not_publish_untrusted_values(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "plan.json"
            source.write_text(json.dumps(self.plan("unknown.SECRET_SENTINEL", ["update"])),
                              encoding="utf-8")
            result = subprocess.run(
                [sys.executable, "-B", spec.origin, "review", str(source),
                 str(Path(directory) / "summary")],
                capture_output=True, text=True, check=False)
        self.assertEqual(result.returncode, 1)
        self.assertIn("raw details withheld", result.stderr)
        self.assertNotIn("SECRET_SENTINEL", result.stderr + result.stdout)

    def test_incomplete_state_cannot_prepare_variables(self):
        with self.assertRaises(review_plan.UnsafePlan):
            review_plan.prepare(
                {"resources": []},
                "ghcr.io/rajbos/copilot-sharing-server@sha256:" + "a" * 64,
                "cc0b793a-2687-4410-ba1e-fbbf65581f51")

    def test_prepare_preserves_existing_credentials_privately(self):
        variables = self.prepare(self.state())
        self.assertEqual(variables["github_client_secret"], "OAUTH_SENTINEL")
        self.assertEqual(variables["session_secret"], "SESSION_SENTINEL")
        self.assertEqual(variables["min_replicas"], 1)
        self.assertEqual(variables["custom_domain"], review_plan.DOMAIN)

    def test_prepare_rejects_wrong_scope_missing_secrets_and_binding(self):
        for failure in ("scope", "secrets", "binding"):
            state = self.state()
            for resource in state["resources"]:
                if resource["type"] == "azurerm_container_app":
                    app = resource["instances"][0]["attributes"]
                    if failure == "scope":
                        app["id"] = "/subscriptions/production/resourceGroups/production/app"
                    elif failure == "secrets":
                        app["secret"] = []
                if failure == "binding" and resource["type"] == "null_resource" and resource["name"] == "cert_binding":
                    resource["instances"][0]["attributes"]["triggers"]["hostname"] = "wrong.example"
            with self.subTest(failure=failure), self.assertRaises(review_plan.UnsafePlan):
                self.prepare(state)

    def test_prepare_rejects_other_resources_in_the_same_group(self):
        for resource_type, key in [
            ("azurerm_storage_share", "id"),
            ("azurerm_storage_share", "storage_account_id"),
            ("azurerm_container_app_environment_storage", "share_name"),
            ("azurerm_container_app_environment_storage", "container_app_environment_id"),
            ("azurerm_container_app", "container_app_environment_id"),
            ("random_string", "result"),
        ]:
            state = self.state()
            for resource in state["resources"]:
                if resource["type"] == resource_type:
                    attributes = resource["instances"][0]["attributes"]
                    attributes[key] = attributes[key] + "-other"
            with self.subTest(resource=resource_type, key=key), \
                    self.assertRaises(review_plan.UnsafePlan):
                self.prepare(state)

    def test_drift_follows_the_same_stop_rules(self):
        for address, actions, expected in [
            ("azurerm_container_app.this", ["update"], False),
            ("azurerm_container_app_environment_managed_certificate.this[0]", ["update"], True),
            ("azurerm_storage_share.data", ["delete"], True),
        ]:
            plan = self.plan(address, actions)
            plan["resource_drift"] = plan.pop("resource_changes")
            with self.subTest(address=address, actions=actions):
                summary, stopped = review_plan.review(plan)
                self.assertEqual(stopped, expected)
                self.assertIn("| drift |", summary)
                self.assertNotIn("SENTINEL", summary)
        with self.assertRaises(review_plan.UnsafePlan):
            review_plan.review({"complete": True, "resource_drift":
                                self.plan("unknown.this", ["update"])["resource_changes"]})

    def test_live_binding_must_match(self):
        state = self.state()
        certificate = next(
            r["instances"][0]["attributes"]["id"] for r in state["resources"]
            if r["type"] == "azurerm_container_app_environment_managed_certificate")
        good = {"name": review_plan.DOMAIN, "bindingType": "SniEnabled",
                "certificateId": certificate}

        def app(domains):
            return {"properties": {"configuration": {"ingress": {"customDomains": domains}}}}

        review_plan.verify_binding(app([good]), review_plan.SUBSCRIPTION)
        for domains in (
            None, [], [good, good],
            [{**good, "name": "wrong.example"}],
            [{**good, "bindingType": "Disabled"}],
            [{**good, "certificateId": certificate + "-other"}],
        ):
            with self.subTest(domains=domains), self.assertRaises(review_plan.UnsafePlan):
                review_plan.verify_binding(app(domains), review_plan.SUBSCRIPTION)

    def test_state_written_during_planning_is_rejected(self):
        before = {"lineage": "a", "serial": 1}
        review_plan.verify_unchanged(before, dict(before))
        for after in ({"lineage": "a", "serial": 2}, {"lineage": "b", "serial": 1}):
            with self.subTest(after=after), self.assertRaises(review_plan.UnsafePlan):
                review_plan.verify_unchanged(before, after)


if __name__ == "__main__":
    unittest.main()
