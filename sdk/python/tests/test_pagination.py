"""Tests for the Python StreamPaginator."""

import unittest

from fluxora.pagination import StreamPaginator


class TestStreamPaginator(unittest.TestCase):
    def test_auto_paginate_yields_all_streams_in_order(self):
        pages = [
            {
                "data": {
                    "streams": [{"id": "1"}, {"id": "2"}],
                    "has_more": True,
                    "next_cursor": "cursor-1",
                },
                "meta": {},
            },
            {
                "data": {
                    "streams": [{"id": "3"}],
                    "has_more": False,
                    "next_cursor": None,
                    "total": 3,
                },
                "meta": {},
            },
        ]
        index = {"n": 0}

        def fetch_page(**kwargs):
            page = pages[index["n"]]
            index["n"] += 1
            return page

        paginator = StreamPaginator(fetch_page, limit=2, include_total=True)
        result = list(paginator.auto_paginate())

        self.assertEqual([item["id"] for item in result], ["1", "2", "3"])
        self.assertFalse(paginator._has_more)
        self.assertEqual(paginator.total, 3)
        self.assertEqual(paginator._page_count, 2)

    def test_stops_on_has_more_false(self):
        pages = [
            {
                "data": {
                    "streams": [{"id": "1"}],
                    "has_more": False,
                    "next_cursor": None,
                },
                "meta": {},
            }
        ]
        index = {"n": 0}

        def fetch_page(**kwargs):
            page = pages[index["n"]]
            index["n"] += 1
            return page

        paginator = StreamPaginator(fetch_page, limit=1)
        result = list(paginator.auto_paginate())
        self.assertEqual([item["id"] for item in result], ["1"])
        self.assertEqual(index["n"], 1)

    def test_max_pages_guard_prevents_infinite_loop(self):
        def fetch_page(**kwargs):
            return {
                "data": {
                    "streams": [{"id": "1"}],
                    "has_more": True,
                    "next_cursor": "cursor",
                },
                "meta": {},
            }

        paginator = StreamPaginator(fetch_page, limit=1, max_pages=2)
        result = list(paginator.auto_paginate())
        self.assertEqual(len(result), 2)
        self.assertEqual(paginator._page_count, 2)

    def test_backward_compat_meta_next_cursor(self):
        pages = [
            {
                "data": {"streams": [{"id": "a"}], "has_more": True},
                "meta": {"next_cursor": "meta-cursor"},
            },
            {
                "data": {"streams": [{"id": "b"}], "has_more": False},
                "meta": {},
            },
        ]
        index = {"n": 0}

        def fetch_page(**kwargs):
            page = pages[index["n"]]
            index["n"] += 1
            return page

        paginator = StreamPaginator(fetch_page)
        result = list(paginator.auto_paginate())
        self.assertEqual([item["id"] for item in result], ["a", "b"])

    def test_next_page_returns_none_when_exhausted(self):
        pages = [
            {
                "data": {
                    "streams": [{"id": "1"}],
                    "has_more": False,
                    "next_cursor": None,
                },
                "meta": {},
            }
        ]
        index = {"n": 0}

        def fetch_page(**kwargs):
            page = pages[index["n"]]
            index["n"] += 1
            return page

        paginator = StreamPaginator(fetch_page)
        first = paginator.__next__()
        self.assertEqual([item["id"] for item in first], ["1"])
        with self.assertRaises(StopIteration):
            paginator.__next__()


if __name__ == "__main__":
    unittest.main()