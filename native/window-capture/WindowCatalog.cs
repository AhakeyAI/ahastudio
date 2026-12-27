namespace WindowCapture;

// No handle is retained. A catalog can be sealed once and consumed at most once.
internal sealed class WindowCatalog<T> where T : class
{
    private readonly Dictionary<string, (T Item, string Title)> items = new();
    private bool sealedList;
    internal record Option(string kind, string token, string name);

    internal string Bind(T item, string title)
    {
        if (sealedList) throw new InvalidOperationException();
        var key = Guid.NewGuid().ToString("N");
        items.Add(key, (item, title));
        return key;
    }

    internal Option[] Seal()
    {
        if (sealedList) throw new InvalidOperationException();
        sealedList = true;
        return items.Select(x => new Option("window", x.Key, x.Value.Title)).ToArray();
    }

    internal bool Authorize(string token, Func<bool> approve, Action<T, string> start)
    {
        if (!sealedList) throw new InvalidOperationException();
        bool found = items.TryGetValue(token, out var bound);
        items.Clear();
        if (!found || !approve()) return false;
        start(bound.Item, bound.Title);
        return true;
    }
}
