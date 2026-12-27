"""xChain Testnet 2 SDK. For isolated tests with disposable test coins only."""
from .network import Network, NetworkError, get_network, check_rules
from .address import address, address_script, script_address
from .crypto import Key, SignatureError, verify
from .rpc import Client, RPCError
from .script import CScript, p2pqh, p2sh32, sha256, hash256
from .transaction import TxInput, TxOutput, Transaction, COIN, TX_EXPIRY_VERSION

__version__ = '1.0.0rc2'

__all__ = [
    'Network', 'NetworkError', 'get_network', 'check_rules', 'address', 'address_script',
    'script_address', 'Key', 'SignatureError', 'verify', 'Client', 'RPCError', 'CScript',
    'p2pqh', 'p2sh32', 'sha256', 'hash256', 'TxInput', 'TxOutput', 'Transaction',
    'COIN', 'TX_EXPIRY_VERSION',
]
