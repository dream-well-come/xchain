"""外部插件和团队服务的可选依赖，与 suite.mjs 使用同一套目录规则。"""
import os
from pathlib import Path

parent = Path(__file__).resolve().parents[2]
ROOT = Path(os.environ.get('WEB3AI_SUITE_ROOT', parent.parent if parent.name == 'market' else parent))
if not ROOT.is_absolute():
    raise ValueError('WEB3AI_SUITE_ROOT 需要绝对路径')
BACKEND = ROOT / 'wallet/upstream/backend'
TEAM = ROOT / 'scripts/team'
