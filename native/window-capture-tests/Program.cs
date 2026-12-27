using WindowCapture;

// A reused numeric handle may lead to a replacement, but the capture callback must
// receive only the object bound before the authorization prompt.
foreach (var scenario in new[] { "normal", "replaced", "late", "lost", "handoff", "cancel", "unknown", "expired" })
{
    var first = new FakeWindow("Editor", 42);
    var replacement = new FakeWindow("Editor", 42);
    var current = first;
    var windows = new WindowCatalog<FakeWindow>();
    var token = windows.Bind(current, current.Title);
    var offered = windows.Seal();
    if (offered.Single().kind != "window" || offered.Single().token != token || first.Reads > 0) throw new Exception();
    if (scenario is "replaced" or "lost" or "late") { first.Gone = true; current = replacement; }
    var choice = scenario == "unknown" ? new string('0',32) : token;
    var grants = 0;
    var completed = windows.Authorize(choice, () => {
        if (first.Reads != 0) throw new Exception("early frame");
        if (scenario == "handoff") { first.Gone = true; current = replacement; }
        return scenario is not ("cancel" or "expired");
    }, (item,title) => {
        grants++;
        if (!ReferenceEquals(item, first) || title != first.Title) throw new Exception("identity changed");
        if (!item.Gone) item.Reads++;
    });
    if (windows.Authorize(token, () => true, (_,_) => throw new Exception("replay"))) throw new Exception();
    if (replacement.Reads != 0 || first.Reads != (scenario=="normal"?1:0) ||
        completed != (scenario is not ("unknown" or "cancel" or "expired")) || grants!=(completed?1:0))
        throw new Exception(scenario);
    Console.WriteLine($"{scenario} original={first.Reads} replacement={replacement.Reads}");
}
sealed class FakeWindow(string title,int handle)
{
    internal readonly string Title=title;
    internal readonly int Handle=handle;
    internal bool Gone;
    internal int Reads;
}
