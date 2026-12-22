"""
Cursor Pagination Helpers
~~~~~~~~~~~~~~~~~~~~~~~~~

Iterator implementing cursor-based pagination semantics per src/validation/paginationSchema.ts.
"""

from typing import TypeVar, Generic, List, Optional, Callable, Iterator, Any, Mapping, cast

T = TypeVar("T")

DEFAULT_MAX_PAGES = 10000


class StreamPaginator(Generic[T]):
    """
    Cursor-based pagination helper for listing streams.

    Automatically handles fetching pages, managing opaque cursor tokens (`next_cursor`),
    and enforcing limit constraints (1..100, default 20) per src/validation/paginationSchema.ts.

    The server returns a page shaped as::

        {"streams": [...], "has_more": bool, "next_cursor": str | None, "total?": int}

    nested under ``res["data"]``. ``meta.next_cursor`` is still honoured as a
    backward-compatible fallback.

    :param fetch_page: Function executing HTTP page request with query parameters.
    :param limit: Results per page (1..100, default 20).
    :param status: Optional stream status filter ('scheduled', 'active', 'paused', 'completed', 'cancelled').
    :param sender: Optional Stellar sender address filter.
    :param recipient: Optional Stellar recipient address filter.
    :param include_total: Whether to compute point-in-time total match count.
    :param max_pages: Safety cap on the number of pages fetched (default 10000).
    """

    def __init__(
        self,
        fetch_page: Callable[..., Mapping[str, Any]],
        limit: int = 20,
        status: Optional[str] = None,
        sender: Optional[str] = None,
        recipient: Optional[str] = None,
        include_total: bool = False,
        max_pages: int = DEFAULT_MAX_PAGES,
        maxPages: Optional[int] = None,
        **kwargs: Any,
    ):
        # Backward/TS-style compatibility: allow a params dict to be passed
        # positionally or via ``params=``.
        params = None
        if isinstance(limit, dict):
            params = limit
            limit = 20
        if isinstance(kwargs.get("params"), dict):
            params = kwargs.pop("params")
        if params is not None:
            limit = params.get("limit", limit)
            status = params.get("status", status)
            sender = params.get("sender", sender)
            recipient = params.get("recipient", recipient)
            include_total = params.get("include_total", params.get("includeTotal", include_total))
            max_pages = params.get("max_pages", params.get("maxPages", max_pages))

        if maxPages is not None:
            max_pages = maxPages
        if "maxPages" in kwargs and kwargs.get("maxPages") is not None:
            max_pages = kwargs.pop("maxPages")

        if limit < 1 or limit > 100:
            raise ValueError("limit must be an integer between 1 and 100 per paginationSchema")
        self.fetch_page = fetch_page
        self.limit = limit
        self.status = status
        self.sender = sender
        self.recipient = recipient
        self.include_total = include_total
        self.max_pages = max_pages
        self._max_pages = max_pages
        self._next_cursor: Optional[str] = None
        self._has_more: bool = True
        self._page_count: int = 0
        self.total: Optional[int] = None
        self._total: Optional[int] = None

    def __iter__(self) -> Iterator[List[T]]:
        """Iterate page-by-page, yielding lists of items."""
        return self

    def __next__(self) -> List[T]:
        if not self._has_more:
            raise StopIteration
        if self._page_count >= self._max_pages:
            self._has_more = False
            raise StopIteration

        res = self.fetch_page(
            cursor=self._next_cursor,
            limit=self.limit,
            status=self.status,
            sender=self.sender,
            recipient=self.recipient,
            include_total=self.include_total,
        )

        page_data = res.get("data", [])
        data = page_data
        if isinstance(page_data, dict) and "streams" in page_data:
            data = page_data["streams"]
        meta = res.get("meta", {})

        next_cursor = None
        if isinstance(page_data, dict):
            next_cursor = page_data.get("next_cursor")
        elif isinstance(meta, dict):
            next_cursor = meta.get("next_cursor")
        # Read the page from ``res["data"]`` (server envelope) with backward
        # compatibility for callers that pass the page directly.
        if isinstance(res, dict) and "data" in res:
            page = res["data"]
        else:
            page = res.get("data", {}) if isinstance(res, dict) else getattr(res, "data", {})

        if isinstance(page, dict):
            if "streams" in page:
                streams = page["streams"]
            else:
                streams = page.get("streams", [])
            has_more = page.get("has_more", False)
            next_cursor = page.get("next_cursor")
        elif isinstance(page, list):
            streams = page
            has_more = False
            next_cursor = None
        else:
            streams = getattr(page, "streams", []) if hasattr(page, "streams") else []
            has_more = getattr(page, "has_more", False) if hasattr(page, "has_more") else False
            next_cursor = getattr(page, "next_cursor", None) if hasattr(page, "next_cursor") else None

        # Backward compatibility: fall back to meta.next_cursor.
        if next_cursor is None:
            meta = None
            if isinstance(res, dict):
                meta = res.get("meta", {})
            else:
                meta = getattr(res, "meta", None)
            if isinstance(meta, dict):
                next_cursor = meta.get("next_cursor")
            elif hasattr(meta, "next_cursor"):
                next_cursor = getattr(meta, "next_cursor")

        # Expose total when include_total=True (or whenever the server sends it).
        if isinstance(page, dict) and "total" in page:
            self.total = page.get("total")
            self._total = self.total
        elif hasattr(page, "total"):
            self.total = getattr(page, "total")
            self._total = self.total

        self._page_count += 1
        if next_cursor and has_more:
            self._next_cursor = next_cursor
        else:
            self._has_more = False

        return cast(List[T], data)
        return streams

    def auto_paginate(self) -> Iterator[T]:
        """
        Flatten page iterations into a continuous generator of individual items.

        :return: Generator yielding single items sequentially across all pages.
        """
        for page in self:
            for item in page:
                yield item

    # Convenience aliases mirroring the TypeScript paginator.
    @property
    def has_more_pages(self) -> bool:
        return self._has_more

    @property
    def pages_fetched(self) -> int:
        return self._page_count

    @property
    def current_cursor(self) -> Optional[str]:
        return self._next_cursor
