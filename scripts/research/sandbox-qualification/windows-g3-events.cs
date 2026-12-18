// Research only: read bounded Application events for the original G3 failure, never launch a workload.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Diagnostics.Eventing.Reader;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Xml;
using System.Xml.Linq;

internal static class WindowsG3Events
{
    const string RunName = "g3-events-20261126-a1";
    const string OriginalRoot = @"C:\CrabotQualification\g3-20261124-58750dc4ba55ea16\";
    const string Start = "2026-11-24T07:00:00.000Z", End = "2026-11-24T07:30:00.000Z";
    static readonly string Root = @"C:\CrabotQualification\" + RunName;
    static readonly Stopwatch Clock = Stopwatch.StartNew();
    static readonly Timer Deadline = new Timer(delegate(object unused) { Environment.Exit(124); }, null, 20000, Timeout.Infinite);
    static readonly XNamespace Ns = "http://schemas.microsoft.com/win/2004/08/events/event";
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 65536 };
    static Dictionary<string, object> D(params object[] fields)
    {
        var result = new Dictionary<string, object>();
        for (int i=0; i<fields.Length; i+=2) result.Add((string)fields[i], fields[i+1]);
        return result;
    }
    static void Need(bool condition) { if (!condition) throw new InvalidOperationException("diagnostic guard failed"); }
    static string Hash(string file)
    {
        using (var stream=File.OpenRead(file)) using (var hash=SHA256.Create())
            return BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
    }
    static string Named(XDocument doc, string name)
    {
        foreach (var value in doc.Descendants(Ns+"Data"))
            if ((string)value.Attribute("Name")==name) return value.Value;
        return null;
    }
    static string SafeName(string value)
    {
        if (String.IsNullOrEmpty(value)) return null;
        string name=Path.GetFileName(value);
        return name.Length<=160 && Regex.IsMatch(name, @"^[A-Za-z0-9_.+ -]+$") ? name : "redacted_nonstandard_name";
    }
    static string Code(string value)
    {
        return value!=null && Regex.IsMatch(value,@"^(0x)?[0-9a-fA-F]{8}$") ? value.ToLowerInvariant() : null;
    }
    static Dictionary<string, object> Select(EventRecord record)
    {
        string xml=record.ToXml(); Need(xml.Length<=65536);
        var settings=new XmlReaderSettings { DtdProcessing=DtdProcessing.Prohibit, XmlResolver=null, MaxCharactersInDocument=65536 };
        XDocument doc;
        using (var input=new StringReader(xml)) using (var reader=XmlReader.Create(input,settings)) doc=XDocument.Load(reader);
        string application=Named(doc,"AppName"), path=Named(doc,"AppPath"), module=Named(doc,"ModuleName"), code=Named(doc,"ExceptionCode");
        bool exact=false;
        if (record.ProviderName=="Application Error" && record.Id==1000)
        {
            if (!String.Equals(application,"wxc-exec.exe",StringComparison.OrdinalIgnoreCase)
                && !String.Equals(application,"G3Payload.exe",StringComparison.OrdinalIgnoreCase)) return null;
            if (path==null || !path.StartsWith(OriginalRoot,StringComparison.OrdinalIgnoreCase)) return null;
            exact=true;
        }
        else if (record.ProviderName==".NET Runtime" && record.Id==1026)
        {
            string text="";
            foreach (var value in doc.Descendants(Ns+"Data")) text+=value.Value+"\n";
            if (text.IndexOf("G3Payload.exe",StringComparison.OrdinalIgnoreCase)>=0) application="G3Payload.exe";
            else if (text.IndexOf("wxc-exec.exe",StringComparison.OrdinalIgnoreCase)>=0) application="wxc-exec.exe";
            else return null;
            var match=Regex.Match(text,@"\b0x[0-9a-fA-F]{8}\b"); code=match.Success?match.Value:null;
        }
        else return null;
        return D("provider",record.ProviderName,"event_id",record.Id,"record_id",record.RecordId,
            "time_utc",record.TimeCreated.HasValue?record.TimeCreated.Value.ToUniversalTime().ToString("o"):null,
            "application",SafeName(application),"module",SafeName(module),"code",Code(code),
            "attribution",exact?"original_fixture_path":"name_and_time_only");
    }
    public static int Main(string[] args)
    {
        var events=new List<Dictionary<string, object>>();
        var report=D("scope","original_G3_Application_events_only","query_start_utc",Start,"query_end_utc",End,
            "completed_query",false,"scanned",0,"matches",events,"workload_launched",false,"policy_changed",false);
        int exit=2; bool outputTrusted=false;
        try
        {
            Need(args.Length==1 && new DriveInfo(Path.GetPathRoot(Path.GetFullPath(args[0]))).VolumeLabel=="CRABOT_G3_EVENTS");
            foreach (string directory in new string[] { @"C:\", @"C:\CrabotQualification", Root })
                Need(Directory.Exists(directory) && (File.GetAttributes(directory)&FileAttributes.ReparsePoint)==0);
            Need(Path.GetDirectoryName(Path.GetFullPath(typeof(WindowsG3Events).Assembly.Location))==Root);
            Need(File.ReadAllText(Path.Combine(Root,".compile-owner")).Trim()==RunName);
            outputTrusted=true;
            using (var marker=new FileStream(Path.Combine(Root,".query-started"),FileMode.CreateNew,FileAccess.Write,FileShare.Read)) { }
            report["source_sha256"]=Hash(Path.Combine(args[0],"windows-g3-events.cs"));
            string query="*[System[(EventID=1000 or EventID=1026) and TimeCreated[@SystemTime>='"+Start+"' and @SystemTime<='"+End+"']]]";
            var selection=new EventLogQuery("Application",PathType.LogName,query) { ReverseDirection=true, TolerateQueryErrors=false };
            using (var reader=new EventLogReader(selection))
            {
                reader.BatchSize=4;
                for (int count=0; count<64; count++)
                {
                    if (Clock.ElapsedMilliseconds>12500) { report["stop_reason"]="deadline"; break; }
                    using (EventRecord record=reader.ReadEvent(TimeSpan.FromMilliseconds(500)))
                    {
                        if (record==null) { report["completed_query"]=true; exit=0; break; }
                        report["scanned"]=count+1;
                        var selected=Select(record); if (selected!=null) events.Add(selected);
                    }
                    if (count==63) report["stop_reason"]="record_limit";
                }
            }
        }
        catch (Exception error) { report["error_type"]=error.GetType().Name; report["hresult"]=error.HResult; }
        if (!outputTrusted) { Console.WriteLine("CRABOT_G3_EVENTS_STOP untrusted_output"); return exit; }
        string text=Json.Serialize(report); var ascii=new StringBuilder();
        foreach (char value in text) if (value>127) ascii.Append("\\u"+((int)value).ToString("x4")); else ascii.Append(value);
        byte[] bytes=Encoding.ASCII.GetBytes(ascii.ToString()+"\r\n"); Need(bytes.Length<=65536);
        string output=Path.Combine(Root,"events.json");
        using (var stream=new FileStream(output,FileMode.CreateNew,FileAccess.Write,FileShare.Read)) stream.Write(bytes,0,bytes.Length);
        Console.WriteLine(ascii.ToString());
        Console.WriteLine("CRABOT_G3_EVENTS_BYTES "+bytes.Length+" SHA256 "+Hash(output));
        Console.WriteLine("CRABOT_G3_EVENTS_EXIT "+exit); GC.KeepAlive(Deadline); return exit;
    }
}
