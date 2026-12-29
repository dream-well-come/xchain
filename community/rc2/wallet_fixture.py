"""仅在没有外部钱包源码的独立版环境跳过插件集成测试。"""
import os
import unittest
from suite import BACKEND

if not (BACKEND/'server/spending.py').is_file() and 'WEB3AI_SUITE_ROOT' not in os.environ:
    raise unittest.SkipTest('插件集成测试需要设置 WEB3AI_SUITE_ROOT')

from plugin import Approval, BrowserSigner, GUEST, Intents, Portal, describe
