using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Management;
using System.Net;
using System.Net.Http;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyTitle("Lis-onTech Print Agent")]
[assembly: System.Reflection.AssemblyProduct("Lis-onTech Print Agent V10")]
[assembly: System.Reflection.AssemblyCompany("Lis-onTech")]
[assembly: System.Reflection.AssemblyVersion("10.0.0.0")]
[assembly: System.Runtime.InteropServices.Guid("3f4c78eb-0937-4b2c-b291-bf75164f89ae")]

namespace LisOnTech.PrintAgentV9
{
    internal static class Program
    {
        internal const string ServiceName = "LisOnTechPrintAgentV9";

        [STAThread]
        private static void Main(string[] args)
        {
            if (args.Any(a => string.Equals(a, "--self-test", StringComparison.OrdinalIgnoreCase)))
            {
                try { new AgentEngine().SelfTest(); Environment.Exit(0); }
                catch { Environment.Exit(3); }
                return;
            }
            if (args.Any(a => string.Equals(a, "--tray", StringComparison.OrdinalIgnoreCase)))
            {
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new TrayContext());
                return;
            }
            if (args.Any(a => string.Equals(a, "--console", StringComparison.OrdinalIgnoreCase)))
            {
                var engine = new AgentEngine();
                Console.CancelKeyPress += delegate(object sender, ConsoleCancelEventArgs e) { e.Cancel = true; engine.Stop(); };
                engine.Run();
                return;
            }
            ServiceBase.Run(new PrintAgentService());
        }
    }

    internal sealed class PrintAgentService : ServiceBase
    {
        private AgentEngine _engine;
        private Thread _thread;
        private volatile bool _stopping;

        internal PrintAgentService()
        {
            ServiceName = Program.ServiceName;
            CanStop = true;
            AutoLog = false;
        }

        protected override void OnStart(string[] args)
        {
            _engine = new AgentEngine();
            _thread = new Thread(new ThreadStart(delegate {
                _engine.Run();
                if (!_stopping) Environment.Exit(2);
            })) { IsBackground = true, Name = "LisOnTechPrintAgentV9" };
            _thread.Start();
        }

        protected override void OnStop()
        {
            _stopping = true;
            if (_engine != null) _engine.Stop();
            if (_thread != null) _thread.Join(TimeSpan.FromSeconds(20));
        }
    }

    internal sealed class AgentEngine
    {
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer { MaxJsonLength = 32 * 1024 * 1024 };
        private readonly HttpClient _http = new HttpClient { Timeout = TimeSpan.FromSeconds(60) };
        private readonly ManualResetEvent _stop = new ManualResetEvent(false);
        private readonly string _root = AppDomain.CurrentDomain.BaseDirectory;
        private readonly string _dataRoot = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "LisOnTech", "PrintAgentV9");
        private Dictionary<string, string> _config;
        private string _queueUrl;
        private string _apiToken;
        private string _printer;
        private string _viewer;
        private string _agentName;
        private int _pollSeconds;
        private int _retentionHours;

        internal void Stop() { _stop.Set(); }

        internal void SelfTest()
        {
            try
            {
                LoadConfiguration();
                AssertPrinterReady();
                Api(new Dictionary<string, object> { { "action", "grooming_print_stats" } });
                Log("AUTOTESTE_OK agente=\"" + _agentName + "\" impressora=\"" + _printer + "\"");
            }
            catch (Exception ex)
            {
                Log("AUTOTESTE_ERRO " + Clean(ex.Message));
                throw;
            }
        }

        internal void Run()
        {
            Mutex singleton = null;
            try
            {
                bool created;
                singleton = new Mutex(true, @"Global\LisOnTechPrintAgentV9-3f4c78eb", out created);
                if (!created) return;
                LoadConfiguration();
                Directory.CreateDirectory(_dataRoot);
                Log("SERVICO_INICIADO agente=\"" + _agentName + "\" impressora=\"" + _printer + "\"");
                Purge();
                while (!_stop.WaitOne(0))
                {
                    try { PollOnce(); }
                    catch (Exception ex) { Log("ERRO " + Clean(ex.Message)); }
                    _stop.WaitOne(TimeSpan.FromSeconds(_pollSeconds));
                }
                Log("SERVICO_PARADO");
            }
            catch (Exception ex)
            {
                try { Log("ERRO_FATAL " + Clean(ex.ToString())); } catch { }
            }
            finally
            {
                if (singleton != null) { try { singleton.ReleaseMutex(); } catch { } singleton.Dispose(); }
            }
        }

        private void LoadConfiguration()
        {
            ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
            var configPath = Path.Combine(_root, "secure", "config.env");
            if (!File.Exists(configPath)) throw new InvalidOperationException("Configuracao nao encontrada: " + configPath);
            _config = File.ReadAllLines(configPath)
                .Select(ParseLine).Where(x => x != null)
                .ToDictionary(x => x.Item1, x => x.Item2, StringComparer.OrdinalIgnoreCase);
            _queueUrl = Required("SIMPLESVET_SALES_QUEUE_URL");
            _apiToken = Required("API_BEARER_TOKEN");
            _printer = Required("SIMPLESVET_GROOMING_PRINTER_NAME");
            _viewer = Required("SIMPLESVET_GROOMING_PDF_VIEWER");
            _pollSeconds = Math.Max(5, Number("SIMPLESVET_GROOMING_PRINT_POLL_SECONDS", 15));
            _retentionHours = Math.Max(1, Number("SIMPLESVET_GROOMING_RETENTION_HOURS", 48));
            _agentName = Environment.MachineName + "-SERVICO-V10";
            if (!File.Exists(_viewer)) throw new InvalidOperationException("Visualizador PDF nao encontrado: " + _viewer);
        }

        private Tuple<string, string> ParseLine(string raw)
        {
            var line = (raw ?? "").Trim();
            if (line.Length == 0 || line.StartsWith("#")) return null;
            var index = line.IndexOf('=');
            if (index < 1) return null;
            var value = line.Substring(index + 1).Trim();
            if (value.Length >= 2 && value[0] == '"' && value[value.Length - 1] == '"') value = value.Substring(1, value.Length - 2);
            return Tuple.Create(line.Substring(0, index).Trim(), value);
        }

        private string Required(string key)
        {
            string value;
            if (!_config.TryGetValue(key, out value) || string.IsNullOrWhiteSpace(value)) throw new InvalidOperationException(key + " nao configurada");
            return value.Trim();
        }

        private int Number(string key, int fallback)
        {
            string value; int parsed;
            return _config.TryGetValue(key, out value) && int.TryParse(value, out parsed) ? parsed : fallback;
        }

        private void PollOnce()
        {
            var result = Api(new Dictionary<string, object> {
                { "action", "grooming_print_claim" }, { "agent", _agentName }, { "printer", _printer }
            });
            object standby;
            if (result.TryGetValue("standby", out standby) && Convert.ToBoolean(standby)) return;
            object jobObject;
            if (!result.TryGetValue("job", out jobObject) || jobObject == null) return;
            var job = jobObject as Dictionary<string, object>;
            if (job == null) throw new InvalidOperationException("Trabalho de impressao invalido");
            var id = Convert.ToInt64(job["id"]);
            var lease = Convert.ToString(job["lease_token"]);
            try
            {
                var bytes = Convert.FromBase64String(Convert.ToString(job["pdf_base64"]));
                if (bytes.Length < 5 || Encoding.ASCII.GetString(bytes, 0, 5) != "%PDF-") throw new InvalidOperationException("PDF invalido");
                var safeName = SafeFileName(Convert.ToString(job["file_name"]));
                var pdfDir = Path.Combine(_dataRoot, "pdfs");
                var receiptDir = Path.Combine(_dataRoot, "recibos");
                Directory.CreateDirectory(pdfDir);
                Directory.CreateDirectory(receiptDir);
                var pdfPath = Path.Combine(pdfDir, id + "-" + safeName);
                var receiptPath = Path.Combine(receiptDir, id + ".ok");
                File.WriteAllBytes(pdfPath, bytes);
                var repeated = File.Exists(receiptPath);
                if (!repeated)
                {
                    Print(pdfPath);
                    File.WriteAllText(receiptPath, DateTime.UtcNow.ToString("o"), Encoding.UTF8);
                }
                Api(new Dictionary<string, object> {
                    { "action", "grooming_print_complete" }, { "id", id }, { "lease_token", lease },
                    { "printer", _printer }, { "verification", "windows_spooler_completed" }
                });
                Log("IMPRESSAO_OK id=" + id + " arquivo=\"" + safeName + "\" repetida=" + repeated);
            }
            catch (Exception ex)
            {
                try { Api(new Dictionary<string, object> {
                    { "action", "grooming_print_fail" }, { "id", id }, { "lease_token", lease },
                    { "error", Clean(ex.Message) }, { "manual_review", true }
                }); } catch { }
                Log("IMPRESSAO_ERRO id=" + id + " erro=\"" + Clean(ex.Message) + "\"");
            }
            Purge();
        }

        private Dictionary<string, object> Api(Dictionary<string, object> body)
        {
            var request = new HttpRequestMessage(HttpMethod.Post, _queueUrl);
            request.Headers.Add("X-API-Key", _apiToken);
            request.Content = new StringContent(_json.Serialize(body), Encoding.UTF8, "application/json");
            var response = _http.SendAsync(request).GetAwaiter().GetResult();
            var text = response.Content.ReadAsStringAsync().GetAwaiter().GetResult();
            var result = _json.DeserializeObject(text) as Dictionary<string, object>;
            object ok;
            if (!response.IsSuccessStatusCode || result == null || !result.TryGetValue("ok", out ok) || !Convert.ToBoolean(ok))
            {
                object error;
                throw new InvalidOperationException(result != null && result.TryGetValue("error", out error) ? Convert.ToString(error) : "Servidor HTTP " + (int)response.StatusCode);
            }
            return result;
        }

        private void Print(string pdfPath)
        {
            AssertPrinterReady();
            var initial = GetPrinterSnapshot();
            var arguments = "-print-to \"" + _printer.Replace("\"", "") + "\" -silent \"" + pdfPath + "\"";
            var process = Process.Start(new ProcessStartInfo {
                FileName = _viewer, Arguments = arguments, UseShellExecute = false,
                CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden
            });
            if (process == null) throw new InvalidOperationException("Nao foi possivel iniciar a impressao");
            var deadline = DateTime.UtcNow.AddSeconds(120);
            DateTime? exitedAt = null;
            var observedJobs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            while (DateTime.UtcNow < deadline)
            {
                AssertPrinterReady();
                process.Refresh();
                if (process.HasExited && !exitedAt.HasValue)
                {
                    exitedAt = DateTime.UtcNow;
                    if (process.ExitCode != 0) throw new InvalidOperationException("O visualizador retornou codigo " + process.ExitCode);
                }

                var current = GetPrinterSnapshot();
                foreach (var job in current.Jobs)
                {
                    if (!initial.Jobs.ContainsKey(job.Key)) observedJobs.Add(job.Key);
                    if (observedJobs.Contains(job.Key) && HasPrintError(job.Value))
                        throw new ManualReviewException("A fila do Windows informou falha no trabalho: " + job.Value);
                }
                var trackedStillQueued = observedJobs.Any(name => current.Jobs.ContainsKey(name));
                if (observedJobs.Count > 0 && !trackedStillQueued)
                {
                    if (!process.HasExited) { try { process.CloseMainWindow(); } catch { } }
                    AssertPrinterReady();
                    return;
                }
                if (exitedAt.HasValue && observedJobs.Count == 0 && (DateTime.UtcNow - exitedAt.Value).TotalSeconds >= 15)
                    throw new ManualReviewException("O programa terminou, mas o Windows nao registrou o trabalho na fila da impressora");
                Thread.Sleep(250);
            }
            try { if (!process.HasExited) process.Kill(); } catch { }
            throw new ManualReviewException("O trabalho permaneceu na fila ou nao teve conclusao confirmada em 120 segundos");
        }

        private PrinterSnapshot GetPrinterSnapshot()
        {
            var snapshot = new PrinterSnapshot();
            using (var searcher = new ManagementObjectSearcher("SELECT Name, Status, JobStatus FROM Win32_PrintJob"))
            using (var results = searcher.Get())
            {
                foreach (var job in results.Cast<ManagementObject>())
                {
                    var name = Convert.ToString(job["Name"] ?? "");
                    if (!name.StartsWith(_printer + ",", StringComparison.OrdinalIgnoreCase)) continue;
                    snapshot.Jobs[name] = Clean(Convert.ToString(job["Status"] ?? "") + " " + Convert.ToString(job["JobStatus"] ?? ""));
                }
            }
            return snapshot;
        }

        private static bool HasPrintError(string state)
        {
            var value = (state ?? "").ToUpperInvariant();
            return new[] { "ERROR", "ERRO", "OFFLINE", "PAPER OUT", "SEM PAPEL", "PAUSED", "PAUSADO", "BLOCKED", "INTERVENTION" }
                .Any(value.Contains);
        }

        private void AssertPrinterReady()
        {
            var escaped = _printer.Replace("\\", "\\\\").Replace("'", "''");
            using (var searcher = new ManagementObjectSearcher("SELECT Name, WorkOffline, PrinterStatus, DetectedErrorState FROM Win32_Printer WHERE Name='" + escaped + "'"))
            using (var results = searcher.Get())
            {
                var printer = results.Cast<ManagementObject>().FirstOrDefault();
                if (printer == null) throw new InvalidOperationException("Impressora nao encontrada pelo servico: " + _printer);
                if (Convert.ToBoolean(printer["WorkOffline"] ?? false)) throw new InvalidOperationException("Impressora offline: " + _printer);
                var status = Convert.ToInt32(printer["PrinterStatus"] ?? 0);
                var error = Convert.ToInt32(printer["DetectedErrorState"] ?? 0);
                if (status == 6 || status == 7) throw new InvalidOperationException("Impressora indisponivel: " + _printer);
                if (new[] { 4, 6, 7, 8, 9, 10, 11 }.Contains(error)) throw new InvalidOperationException("A impressora informou erro fisico " + error);
            }
        }

        private void Purge()
        {
            var cutoff = DateTime.UtcNow.AddHours(-_retentionHours);
            foreach (var folder in new[] { Path.Combine(_dataRoot, "pdfs"), Path.Combine(_dataRoot, "recibos") })
            {
                Directory.CreateDirectory(folder);
                foreach (var file in Directory.GetFiles(folder))
                    try { if (File.GetLastWriteTimeUtc(file) < cutoff) File.Delete(file); } catch { }
            }
        }

        private string SafeFileName(string value)
        {
            var name = Path.GetFileName(string.IsNullOrWhiteSpace(value) ? "documento.pdf" : value);
            foreach (var invalid in Path.GetInvalidFileNameChars()) name = name.Replace(invalid, '-');
            return name;
        }

        private void Log(string message)
        {
            Directory.CreateDirectory(_dataRoot);
            File.AppendAllText(Path.Combine(_dataRoot, "agent.log"), DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + message + Environment.NewLine, Encoding.UTF8);
        }

        private static string Clean(string value) { return string.Join(" ", (value ?? "").Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries)).Trim(); }
    }

    internal sealed class PrinterSnapshot
    {
        internal readonly Dictionary<string, string> Jobs = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    }

    internal sealed class ManualReviewException : Exception
    {
        internal ManualReviewException(string message) : base(message) { }
    }

    internal sealed class TrayContext : ApplicationContext
    {
        private readonly NotifyIcon _icon;
        private readonly ToolStripMenuItem _status;
        private readonly System.Windows.Forms.Timer _timer;

        internal TrayContext()
        {
            _status = new ToolStripMenuItem("Verificando servico...") { Enabled = false };
            var menu = new ContextMenuStrip();
            menu.Items.Add(_status);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Abrir painel", null, delegate { Process.Start("https://andrejrs.com.br/painel/?pagina=simplesvet"); });
            menu.Items.Add("Abrir registros", null, delegate { Process.Start(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "LisOnTech", "PrintAgentV9")); });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Ocultar icone", null, delegate { ExitThread(); });
            var brandIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath) ?? SystemIcons.Application;
            _icon = new NotifyIcon {
                Icon = brandIcon, Text = "Lis-onTech - Impressao permanente",
                Visible = true, ContextMenuStrip = menu
            };
            _icon.DoubleClick += delegate { Process.Start("https://andrejrs.com.br/painel/?pagina=simplesvet"); };
            _timer = new System.Windows.Forms.Timer { Interval = 10000 };
            _timer.Tick += delegate { RefreshStatus(); };
            _timer.Start();
            RefreshStatus();
            _icon.ShowBalloonTip(4000, "Lis-onTech", "Servico permanente de impressao iniciado.", ToolTipIcon.Info);
        }

        private void RefreshStatus()
        {
            try
            {
                using (var service = new ServiceController(Program.ServiceName))
                    _status.Text = service.Status == ServiceControllerStatus.Running ? "Servico ativo" : "Servico: " + service.Status;
            }
            catch { _status.Text = "Servico nao instalado"; }
        }

        protected override void ExitThreadCore()
        {
            _timer.Stop();
            _icon.Visible = false;
            _icon.Dispose();
            base.ExitThreadCore();
        }
    }
}
