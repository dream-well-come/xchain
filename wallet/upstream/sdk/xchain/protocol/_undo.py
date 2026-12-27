"""Transactional block undo for the SQLite read model. Never changes a node."""
from ._tables import IndexErrorLocal, checked, checksum, dump, load


DESCRIPTORS = ("_accounts", "_grants", "_payments")
JOURNAL = """CREATE TABLE undo (
    h INTEGER PRIMARY KEY, block_id TEXT NOT NULL, parent TEXT NOT NULL,
    body TEXT NOT NULL, digest BLOB NOT NULL)"""


class Unavailable(IndexErrorLocal):
    """Only the optimization is unavailable. Rebuild from saved blocks."""


def prepare(db):
    # Table writes use INSERT OR REPLACE. SQLite runs the DELETE trigger on
    # replaced rows only with recursive_triggers enabled on this connection.
    db.execute("PRAGMA recursive_triggers=ON")
    db.execute("CREATE TEMP TABLE recording (cut INTEGER NOT NULL)")
    db.execute("""CREATE TEMP TABLE before_state (
        seq INTEGER PRIMARY KEY, n TEXT, k TEXT, v TEXT, d BLOB)""")
    db.execute("""CREATE TEMP TRIGGER save_previous BEFORE DELETE ON main.state
        WHEN old.seq <= (SELECT cut FROM recording)
        BEGIN
          INSERT INTO before_state VALUES(old.seq, old.n, old.k, old.v, old.d);
        END""")


def bounds(db):
    return db.execute("""SELECT ifnull((SELECT max(seq) FROM state),0),
                                ifnull((SELECT max(seq) FROM events),0)""").fetchone()


def start(db):
    if not db.in_transaction or db.execute("PRAGMA recursive_triggers").fetchone() != (1,):
        raise IndexErrorLocal("undo recording unavailable")
    cut = bounds(db)
    db.execute("INSERT INTO recording VALUES(?)", (cut[0],))
    return cut


def finish(db, height, block_id, parent, cut):
    db.execute("DELETE FROM recording")
    # State rows created and removed in the same block never need saving.
    rows = db.execute("SELECT seq,n,k,v,d FROM before_state ORDER BY seq").fetchall()
    db.execute("DELETE FROM before_state")
    body = dump((cut, bounds(db)[1], rows))
    key = dump((height, block_id, parent))
    db.execute("INSERT INTO undo VALUES(?,?,?,?,?)",
               (height, block_id, parent, body, checksum("undo", key, body)))


def _step(db, h, current, parent):
    row = db.execute("SELECT block_id,parent,body,digest FROM undo WHERE h=?", (h,)).fetchone()
    key = dump((h, current, parent))
    if (row is None or row[:2] != (current, parent) or not isinstance(row[2], str)
            or row[3] != checksum("undo", key, row[2])):
        raise Unavailable("missing or damaged undo frame")
    try:
        (boundary, events), end, rows = load(row[2])
        if not (0 <= events <= end == bounds(db)[1] and boundary >= 0):
            raise Unavailable("unexpected event boundary")
        for seq, name, k, raw, digest in rows:
            if not 0 < seq <= boundary or name in DESCRIPTORS:
                raise Unavailable("unexpected prior row")
            checked(name, k, raw, digest)
    except (TypeError, KeyError, ValueError) as exc:
        raise Unavailable("unusable undo frame") from exc

    # AUTOINCREMENT prevents a later insert from reusing a deleted row's
    # sequence. Descriptors are caller evidence, independent of chain state.
    db.execute("DELETE FROM events WHERE seq>?", (events,))
    db.execute("DELETE FROM state WHERE seq>? AND n NOT IN (?,?,?)", (boundary, *DESCRIPTORS))
    db.executemany("INSERT INTO state(seq,n,k,v,d) VALUES(?,?,?,?,?)", rows)
    db.execute("DELETE FROM undo WHERE h=?", (h,))


def rewind(view, height):
    """Try the entire suffix atomically, or leave the caller at its original tip."""
    db = view.db
    if not db.in_transaction or not 0 <= height <= view._tip:
        raise IndexErrorLocal("invalid rewind")
    db.execute("SAVEPOINT rewind_suffix")
    try:
        for h in range(view._tip, height, -1):
            parent = view._blocks[h-1] if h > 1 else view._genesis
            _step(db, h, view._blocks[h], parent)
            if h in view._blocks or (h > 1 and view._blocks.get(h-1) != parent):
                raise Unavailable("inconsistent undo result")
    except Unavailable:
        db.execute("ROLLBACK TO rewind_suffix")
        return False
    finally:
        db.execute("RELEASE rewind_suffix")
    view._tip = height
    view._progress()
    return True
