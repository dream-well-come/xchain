"""Protocol tests use disposable keys and synthetic secrets, never wallet data."""
import json
import os
from pathlib import Path
import subprocess
import unittest

from xchain import Key, sha256
from custody import Receiver, seal, verified_key


class CustodyTests(unittest.TestCase):
    def setUp(self):
        self.signer = Key.generate()
        self.receiver = Receiver(self.signer)
        self.key = verified_key(self.receiver.description, self.signer.pubkey)
        self.secret = os.urandom(32)
        self.order = dict(id='01'*16, secretHash=sha256(self.secret).hex(), digest='02'*32,
                          factorHash='03'*32, packageHash='04'*32)

    def wrap(self):
        return seal(self.key, self.order['id'], self.order, self.secret)

    def test_operator_pin_and_transport_rotation(self):
        other = Key.generate()
        untrusted = Receiver(other).description
        for msg in (untrusted, dict(untrusted, pubkey=self.signer.pubkey.hex()),
                    dict(self.receiver.description, custodyKey=untrusted['custodyKey'])):
            with self.assertRaises(ValueError):
                verified_key(msg, self.signer.pubkey)
        packet = self.wrap()
        self.assertNotEqual(packet, self.wrap())
        self.assertEqual(self.receiver.open(self.order, packet), self.secret)
        restarted = Receiver(self.signer)
        with self.assertRaises(ValueError):
            restarted.open(self.order, packet)
        self.key = verified_key(restarted.description, self.signer.pubkey)
        self.assertEqual(restarted.open(self.order, self.wrap()), self.secret)

    def test_no_plaintext_downgrade_or_swapped_commitment(self):
        packet = self.wrap()
        for invalid in (None, self.secret.hex(), packet[2:], '04'+'00'*124,
                        packet[:-1] + ('0' if packet[-1]!='0' else '1')):
            with self.assertRaises(ValueError):
                self.receiver.open(self.order, invalid)
        for field in self.order:
            with self.assertRaises(ValueError):
                self.receiver.open({**self.order, field:'ff'*32}, packet)

    def test_webcrypto_to_operator(self):
        script = """
          import { readFileSync } from 'node:fs';
          import { custodyEnvelope } from './src/transfer.js';
          const input = JSON.parse(readFileSync(0,'utf8'));
          process.stdout.write(await custodyEnvelope(...input));
        """
        packet = subprocess.check_output(['node','--input-type=module','-e',script],
            cwd=Path(__file__).resolve().parents[1], text=True,
            input=json.dumps([self.key,self.order['id'],self.order,self.secret.hex()]))
        self.assertNotIn(self.secret.hex(), packet)
        self.assertEqual(self.receiver.open(self.order, packet), self.secret)
