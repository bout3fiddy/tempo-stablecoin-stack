"""Render only synthetic public configuration. No daemon, image pull or service startup.

End-to-end contract against the real Compose binary (argv[1:], default `docker compose`): the
opt-in observability overlay adds the collector and changes nothing else but the app's
diagnostics socket, for any public configuration. Hypothesis draws the configuration; the run
count follows SIM_SWEEP like sim/budget.ts. Run with the project venv: .venv/bin/python -I.
"""

import json
import os
import string
import subprocess
import sys
import tempfile
from pathlib import Path

from hypothesis import example, given, settings, strategies as st

root = Path(__file__).resolve().parents[3]
cli = sys.argv[1:] or ["docker", "compose"]
keys = """
RELEASE_ID RP_ID ORIGIN MANIFEST_SHA256 VITE_DEMOUSD_DEPLOYMENT SPONSOR_GAS_LIMIT
SPONSOR_FEE_PER_GAS_LIMIT SPONSOR_PRIORITY_LIMIT SPONSOR_WALLET_DAY_UNITS ISSUER_MINIMUM_UNITS
""".split()
socket = "/tmp/demousd-diagnostics"


def runs(push, sweep):
    return sweep if os.environ.get("SIM_SWEEP") == "1" else push


def render(home, overlay, config):
    args = cli + ["--env-file", "/dev/null", "--profile", "*", "-f", "compose.yaml"]

    if overlay:
        args += ["-f", "deploy/observability/compose.yaml"]

    args += ["config", "--format", "json"]
    env = {**config, "HOME": home, "PATH": os.environ["PATH"]}
    return json.loads(subprocess.check_output(args, cwd=root, env=env))


def check_merge(local, cloud):
    services = cloud["services"]
    assert set(services) == set(local) | {"collector"}
    collector = services["collector"]
    assert "DEMOUSD_DIAGNOSTICS" not in local["app"]["environment"]
    assert all(s["logging"]["driver"] == "none" for s in [*services.values(), *local.values()])
    assert "ports" not in collector and "secrets" not in collector
    assert "environment" not in collector
    assert collector["cap_drop"] == ["ALL"] and collector["read_only"]
    assert collector["user"] == "24001:1000" and "24001" in collector["group_add"]
    assert set(collector["networks"]) == {"diagnostic-egress"}
    volumes = {v["target"]: v for v in collector["volumes"]}
    assert set(volumes) == {socket, "/writer", "/collector", "/diagnostics.env"}
    assert volumes[socket]["source"] == "diagnostic-socket"
    assert not volumes[socket].get("read_only")
    assert all(volumes[v]["read_only"] for v in volumes if v != socket)
    assert volumes["/writer"]["source"] == "/run/demousd-diagnostic-writer"
    assert cloud["volumes"]["diagnostic-socket"]["driver_opts"]["o"].startswith(
        "uid=24001,gid=1000,mode=0710,"
    )
    app = services["app"]
    assert app["environment"].pop("DEMOUSD_DIAGNOSTICS") == "socket"
    mount, = [v for v in app["volumes"] if v["target"] == socket]
    assert mount["source"] == "diagnostic-socket" and mount["read_only"]
    assert mount["volume"]["nocopy"]
    app["volumes"].remove(mount)

    for name in local:

        # In particular: no dependency on the collector, no changes to other mounts or credentials.
        assert services[name] == local[name], name


# Public values as an operator writes them; Compose interpolates them verbatim.
value = st.text(string.ascii_letters + string.digits + "._-", min_size=1, max_size=24).filter(
    lambda text: text[0].isalnum()
)


@settings(derandomize=True, database=None, deadline=None, max_examples=runs(1, 40))
@given(st.fixed_dictionaries({key: value for key in keys}))
# Distinct values, so a merge that mixes up two settings cannot pass by coincidence.
@example({key: key.lower().replace("_", "-") for key in keys})
def overlay_adds_only_the_collector(config):
    with tempfile.TemporaryDirectory(dir=root) as home:
        local = render(home, False, config)["services"]
        cloud = render(home, True, config)

    check_merge(local, cloud)


overlay_adds_only_the_collector()
print("Base and opt-in Compose merge verified (config only).")
