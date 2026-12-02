"""Song reserve tests (no network): python -m unittest discover -s tests -p "test_*.py\""""
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import reserve  # noqa: E402


def audius(i, title, genre="Electronic", plays=10, dur=200):
    return {"id": f"a{i}", "title": title, "user": {"name": f"Artist {i}"}, "genre": genre, "mood": "", "tags": "",
            "bpm": 124, "musical_key": "A minor", "duration": dur, "play_count": plays, "artwork": {}}


class ReserveTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        reserve.init(os.path.join(self.dir, "r.db"), fetch=None)

    def tearDown(self):
        reserve._db.close()

    def test_add_is_idempotent_and_counts_new(self):
        rows = [reserve.from_audius(audius(i, f"Bhangra Night {i}")) for i in range(5)]
        self.assertEqual(reserve.add(rows), 5)
        self.assertEqual(reserve.add(rows), 0, "the same songs are not stored twice")
        self.assertEqual(reserve.stats()["total"], 5)

    def test_unstreamable_and_deleted_tracks_are_skipped(self):
        self.assertIsNone(reserve.from_audius({**audius(1, "x"), "is_streamable": False}))
        self.assertIsNone(reserve.from_audius({**audius(1, "x"), "is_delete": True}))

    def test_search_matches_words_and_skips_bad_lengths(self):
        reserve.add([reserve.from_audius(audius(1, "Punjabi Bhangra Anthem")), reserve.from_audius(audius(2, "Deep House Sunset")),
                     reserve.from_audius(audius(3, "Bhangra Intro", dur=30))])
        hits = reserve.search("bhangra", limit=10)
        self.assertEqual([h["title"] for h in hits], ["Punjabi Bhangra Anthem"], "the 30 s intro is not playable in a set")
        self.assertEqual(reserve.search("bhang", limit=10)[0]["title"], "Punjabi Bhangra Anthem", "prefix match")
        self.assertEqual(len(reserve.search("", limit=10)), 2, "empty query = random sample")

    def test_archive_item_tracks(self):
        meta = {"metadata": {"identifier": "net001", "title": "Album", "creator": "Netlabel Artist", "subject": ["house", "deep"],
                             "licenseurl": "https://creativecommons.org/licenses/by/3.0/"},
                "files": [{"name": "01 Track One.mp3", "format": "VBR MP3", "title": "Track One", "length": "4:05"},
                          {"name": "01 Track One.ogg", "format": "Ogg Vorbis"},
                          {"name": "02_two.mp3", "format": "VBR MP3", "length": "180.5"}]}
        rows = reserve.from_ia_item(meta)
        self.assertEqual([r["title"] for r in rows], ["Track One", "02 two"])
        self.assertEqual(rows[0]["duration"], 245)
        self.assertEqual(rows[0]["url"], "https://archive.org/download/net001/01%20Track%20One.mp3")
        self.assertRegex(rows[0]["id"], r"^IA[0-9a-f]{20}$")
        self.assertEqual(rows[0]["artist"], "Netlabel Artist")
        self.assertIn("house", rows[0]["tags"])

    def test_vocabulary_snowballs_from_titles(self):
        reserve.learn_terms([{"title": "Dhol Jagiro Remix", "genre": "World"}, {"title": "Dhol Beat Remix", "genre": "World"}])
        terms = dict(reserve._db.execute("SELECT term, n FROM terms").fetchall())
        self.assertEqual(terms.get("dhol"), 2)
        self.assertNotIn("remix", terms, "stop words are not search terms")


if __name__ == "__main__":
    unittest.main()
