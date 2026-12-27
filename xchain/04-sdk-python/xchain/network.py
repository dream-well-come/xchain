"""Supported environments; the SDK never guesses from an address."""
from dataclasses import dataclass
from types import MappingProxyType


class NetworkError(ValueError):
    pass


@dataclass(frozen=True)
class Network:
    name: str
    prefix: str
    context: bytes


NETWORKS = MappingProxyType({
    name: Network(name, prefix, f"XCHAIN-{name}-tx-v1".encode('ascii'))
    for name, prefix in [('xctest2', 'xctesttwo'), ('regtest', 'bchreg'), ('xcpriv', 'xcpriv')]
})


def get_network(name='xctest2'):
    if not isinstance(name, str) or name not in NETWORKS:
        raise NetworkError("unknown xChain network")
    return NETWORKS[name]


def check_rules(rules, network='xctest2'):
    net = get_network(network)
    if (not isinstance(rules, dict) or rules.get("network") != net.name
            or rules.get("signature_context") != net.context.decode("ascii")
            or rules.get("pq_active") is not True or rules.get("expiry_active") is not True
            or rules.get("expiry_version") != 0x58430001
            or rules.get("vm_budget_active") is not True
            or rules.get("pq_check_points") != 48000
            or any(k not in rules or rules[k] is not None
                   for k in ("transaction_bytes", "script_bytes", "pq_unlock_bytes"))
            or (network == 'xctest2' and rules.get('profile') != 'xchain-v1-testnet2')):
        raise NetworkError("node profile, network or transaction rules do not match V1")
    return rules
