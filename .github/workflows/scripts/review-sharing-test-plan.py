"""Produce a value-free review of the existing stable-test Terraform deployment."""

import json
import os
import re
import sys
from pathlib import Path


GROUP = "rg-copilot-token-usage-test"
APP = "sharing-server-test"
DOMAIN = "ai-fluency-server-test.devopsjournal.io"
SUBSCRIPTION = "cc0b793a-2687-4410-ba1e-fbbf65581f51"
ADDRESSES = {
    "data.azurerm_resource_group.this",
    "random_string.storage_suffix",
    "azurerm_storage_account.this",
    "azurerm_storage_share.data",
    "azurerm_container_app_environment.this",
    "azurerm_container_app_environment_storage.data",
    "azurerm_container_app.this",
    "null_resource.hostname_registration[0]",
    "azurerm_container_app_environment_managed_certificate.this[0]",
    "null_resource.cert_binding[0]",
}
DOMAIN_ADDRESSES = {
    "null_resource.hostname_registration[0]",
    "azurerm_container_app_environment_managed_certificate.this[0]",
    "null_resource.cert_binding[0]",
}


class UnsafePlan(ValueError):
    """A fixed, secret-free diagnostic that is safe to print."""


def require(condition, message):
    if not condition:
        raise UnsafePlan(message)


def prepare(state, image, subscription):
    require(re.fullmatch(r"ghcr\.io/rajbos/copilot-sharing-server@sha256:[a-f0-9]{64}", image),
            "Invalid stable-test image reference.")
    require(subscription == SUBSCRIPTION, "Unexpected subscription configuration.")
    resources = {}
    for resource in state["resources"]:
        require(not resource.get("module"), "Unexpected state module; refusing inspection.")
        for instance in resource["instances"]:
            address = f'{resource["type"]}.{resource["name"]}'
            if resource["mode"] == "data":
                address = "data." + address
            if "index_key" in instance:
                require(instance["index_key"] == 0, "Unexpected state instance.")
                address += "[0]"
            require(address in ADDRESSES and address not in resources,
                    "Unexpected state resource; refusing inspection.")
            resources[address] = instance["attributes"]
    require(set(resources) == ADDRESSES,
            "Stable-test state is incomplete; reconciliation requires a separate decision.")
    prefix = f"/subscriptions/{subscription}/resourceGroups/{GROUP}/providers/"
    for address, attributes in resources.items():
        if address.startswith("azurerm_"):
            require(attributes["id"].lower().startswith(prefix.lower()),
                    "State resource is outside the stable-test resource group.")
    app = resources["azurerm_container_app.this"]
    environment = resources["azurerm_container_app_environment.this"]
    storage = resources["azurerm_storage_account.this"]
    require(app["name"] == APP and app["resource_group_name"] == GROUP
            and environment["name"] == APP + "-env"
            and storage["name"] == "sharings565o5zl",
            "State does not identify the existing stable-test resources.")
    require(resources["null_resource.hostname_registration[0]"]["triggers"]["hostname"] == DOMAIN,
            "Hostname reconciliation requires a separate decision.")
    certificate = resources["azurerm_container_app_environment_managed_certificate.this[0]"]
    binding = resources["null_resource.cert_binding[0]"]["triggers"]
    require(certificate["name"] == "sharing-cert" and certificate["subject_name"] == DOMAIN
            and binding["hostname"] == DOMAIN and binding["app_id"] == app["id"]
            and binding["cert_id"] == certificate["id"],
            "Certificate reconciliation requires a separate decision.")
    template = app["template"][0]
    container = template["container"][0]
    env = {entry["name"]: entry for entry in container["env"]}
    secrets = {entry["name"]: entry["value"] for entry in app["secret"]}
    require(all(name in env and env[name].get("secret_name") in secrets
                and secrets[env[name]["secret_name"]]
                for name in ("GITHUB_CLIENT_SECRET", "SESSION_SECRET")),
            "Required existing application secrets are missing; refusing defaults.")

    def secret(name):
        entry = env.get(name)
        if entry is None:
            return ""
        return secrets[entry["secret_name"]]

    return {
        "resource_group_name": GROUP,
        "app_name": APP,
        "container_image": image,
        "github_client_id": env["GITHUB_CLIENT_ID"]["value"],
        "github_client_secret": secret("GITHUB_CLIENT_SECRET"),
        "session_secret": secret("SESSION_SECRET"),
        "allowed_github_org": env.get("ALLOWED_GITHUB_ORG", {}).get("value", ""),
        "github_org_check_token": secret("GITHUB_ORG_CHECK_TOKEN"),
        "admin_github_logins": env.get("ADMIN_GITHUB_LOGINS", {}).get("value", ""),
        "min_replicas": template["min_replicas"],
        "custom_domain": DOMAIN,
        "tags": app["tags"],
    }


def review(plan):
    require(not plan.get("errored") and plan.get("complete") is True,
            "Plan is incomplete; no deployability conclusion is available.")
    rows = []
    stopped = False
    for change in plan.get("resource_changes", []):
        address = change["address"]
        require(address in ADDRESSES, "Unexpected planned resource; raw details withheld.")
        actions = change["change"]["actions"]
        require(actions in (["no-op"], ["read"], ["create"], ["update"], ["delete"],
                            ["delete", "create"], ["create", "delete"]),
                "Unexpected plan action; raw details withheld.")
        if actions == ["no-op"]:
            continue
        blocked = "delete" in actions or address in DOMAIN_ADDRESSES or actions == ["create"]
        stopped = stopped or blocked
        rows.append(f"| `{address}` | {', '.join(actions)} | {'STOP' if blocked else 'Review only'} |")
    heading = "STOP: deployment requires a separate decision." if stopped else "Review only; not approval to deploy."
    return "\n".join([
        "## Stable test plan", "", heading, "",
        "| Resource | Actions | Result |", "|---|---|---|",
        *rows, "" if rows else "No resource changes.", "",
        "No resource values, secrets, Terraform output values or raw plan are published.",
    ]), stopped


def main():
    try:
        mode, source, destination = sys.argv[1:4]
        data = json.loads(Path(source).read_text(encoding="utf-8"))
        if mode == "prepare":
            variables = prepare(data, sys.argv[4], os.environ["ARM_SUBSCRIPTION_ID"])
            Path(destination).write_text(json.dumps(variables), encoding="utf-8")
        elif mode == "review":
            summary, stopped = review(data)
            with Path(destination).open("a", encoding="utf-8") as output:
                output.write(summary + "\n")
            if stopped:
                raise UnsafePlan("Plan contains creation, deletion, replacement or domain reconciliation; STOP.")
        else:
            raise UnsafePlan("Unknown inspection mode.")
    except UnsafePlan as error:
        print(f"::error::{error}", file=sys.stderr)
        return 1
    except (KeyError, TypeError, ValueError, IndexError, OSError):
        print("::error::Inspection failed; malformed or unavailable input. Raw details withheld.",
              file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
