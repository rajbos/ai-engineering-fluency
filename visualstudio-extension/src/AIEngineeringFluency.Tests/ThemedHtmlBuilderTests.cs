using AIEngineeringFluency.WebBridge;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace AIEngineeringFluency.Tests
{
    [TestClass]
    public class ThemedHtmlBuilderTests
    {
        // ── ViewToGlobalKey ────────────────────────────────────────────────

        [TestMethod]
        public void ViewToGlobalKey_Details_ReturnsCorrectKey()
        {
            Assert.AreEqual("__INITIAL_DETAILS__", ThemedHtmlBuilder.ViewToGlobalKey("details"));
        }

        [TestMethod]
        public void ViewToGlobalKey_Chart_ReturnsCorrectKey()
        {
            Assert.AreEqual("__INITIAL_CHART__", ThemedHtmlBuilder.ViewToGlobalKey("chart"));
        }

        [TestMethod]
        public void ViewToGlobalKey_Usage_ReturnsCorrectKey()
        {
            Assert.AreEqual("__INITIAL_USAGE__", ThemedHtmlBuilder.ViewToGlobalKey("usage"));
        }

        [TestMethod]
        public void ViewToGlobalKey_Diagnostics_ReturnsCorrectKey()
        {
            Assert.AreEqual("__INITIAL_DIAGNOSTICS__", ThemedHtmlBuilder.ViewToGlobalKey("diagnostics"));
        }

        [TestMethod]
        public void ViewToGlobalKey_Environmental_ReturnsCorrectKey()
        {
            Assert.AreEqual("__INITIAL_ENVIRONMENTAL__", ThemedHtmlBuilder.ViewToGlobalKey("environmental"));
        }

        [TestMethod]
        public void ViewToGlobalKey_Maturity_ReturnsCorrectKey()
        {
            Assert.AreEqual("__INITIAL_MATURITY__", ThemedHtmlBuilder.ViewToGlobalKey("maturity"));
        }

        [TestMethod]
        public void ViewToGlobalKey_FluencyLevelViewer_ReturnsCorrectKey()
        {
            Assert.AreEqual("__INITIAL_FLUENCY_LEVEL_DATA__", ThemedHtmlBuilder.ViewToGlobalKey("fluency-level-viewer"));
        }

        [TestMethod]
        public void ViewToGlobalKey_Efficiency_ReturnsCorrectKey()
        {
            // The efficiency bundle reads only this global; the details fallback would leave it with no data.
            Assert.AreEqual("__INITIAL_EFFICIENCY__", ThemedHtmlBuilder.ViewToGlobalKey("efficiency"));
        }

        [TestMethod]
        public void ViewToGlobalKey_WorkItems_ReturnsCorrectKey()
        {
            Assert.AreEqual("__INITIAL_WORK_ITEMS__", ThemedHtmlBuilder.ViewToGlobalKey("work-items"));
        }

        // ── BuildVsNavScript (Work view navigation) ────────────────────────

        [TestMethod]
        public void BuildVsNavScript_OtherViews_RegisterTheWorkButton()
        {
            foreach (var view in new[] { "details", "chart", "usage", "environmental", "maturity", "fluency-level-viewer" })
            {
                var result = ThemedHtmlBuilder.BuildVsNavScript(view, ThemedHtmlBuilder.ViewToGlobalKey(view), "test-nonce");
                Assert.IsTrue(result.Contains("<script nonce=\"test-nonce\">"), view + ": script must carry the nonce");
                Assert.IsTrue(result.Contains("window.__EXTENSION_POINT_BUTTONS__"), view + ": should register an extension-point button");
                Assert.IsTrue(result.Contains("id: '" + ThemedHtmlBuilder.WorkItemsButtonId + "'"), view + ": button id must be the one the host handles");
                Assert.IsTrue(result.Contains("'workItems.title'"), view + ": label should come from the localization dictionary");
                Assert.IsFalse(result.Contains("vs-btn-details"), view + ": only the Work view gets a back button");
            }
        }

        [TestMethod]
        public void BuildVsNavScript_WorkItemsView_AddsABackButtonInsteadOfLinkingToItself()
        {
            var result = ThemedHtmlBuilder.BuildVsNavScript("work-items", "__INITIAL_WORK_ITEMS__", "test-nonce");
            Assert.IsTrue(result.Contains("<script nonce=\"test-nonce\">"), "Script must carry the nonce");
            Assert.IsTrue(result.Contains("command: 'showDetails'"), "Back button should navigate to details");
            Assert.IsTrue(result.Contains("'nav.btnDetails'"), "Back button label should come from the localization dictionary");
            Assert.IsTrue(result.Contains("window.__INITIAL_WORK_ITEMS__"), "Should read the Work view's own payload for its labels");
            Assert.IsFalse(result.Contains("__EXTENSION_POINT_BUTTONS__"), "The Work view should not link to itself");
        }

        [TestMethod]
        public void BuildVsNavScript_WorkItemsView_GivesTheRowChevronsATextGlyph()
        {
            var result = ThemedHtmlBuilder.BuildVsNavScript("work-items", "__INITIAL_WORK_ITEMS__", "test-nonce");
            Assert.IsTrue(result.Contains(".expand-toggle .codicon-chevron-right::before { content: '\\25B8' !important; }"), "Collapsed rows need a visible chevron without the codicon font");
            Assert.IsTrue(result.Contains(".expand-toggle .codicon-chevron-down::before { content: '\\25BE' !important; }"), "Expanded rows need a visible chevron without the codicon font");
            Assert.IsFalse(ThemedHtmlBuilder.BuildVsNavScript("usage", "__INITIAL_USAGE__", "test-nonce").Contains("codicon"), "The fallback is scoped to the Work view");
        }

        [TestMethod]
        public void ApplyViewState_PutsTheSavedFiltersIntoTheWorkPage()
        {
            var html = ThemedHtmlBuilder.Build("work-items", "{\"data\":null,\"loading\":false}");
            Assert.IsTrue(html.Contains("var saved = " + ThemedHtmlBuilder.ViewStatePlaceholder + ";"), "A fresh page starts without saved state");
            Assert.AreEqual(html, ThemedHtmlBuilder.ApplyViewState(html, null), "No saved state leaves the page as built");

            var applied = ThemedHtmlBuilder.ApplyViewState(html, "{\"status\":\"all\"}");
            Assert.IsTrue(applied.Contains("var saved = {\"status\":\"all\"};"), "The saved state replaces the placeholder");
            Assert.IsFalse(applied.Contains(ThemedHtmlBuilder.ViewStatePlaceholder));
            Assert.IsTrue(applied.Contains("command: 'vsViewState'"), "State changes are reported to the host");
        }

        [TestMethod]
        public void ApplyViewState_LeavesThePlaceholderTextInsideSessionDataAlone()
        {
            // A session title that happens to contain the placeholder text must not be replaced:
            // the state's quotes would end the JSON string early inside an executable script.
            var payload = "{\"data\":{\"items\":[{\"title\":\"" + ThemedHtmlBuilder.ViewStatePlaceholder + "\"}]},\"loading\":false}";
            var html = ThemedHtmlBuilder.Build("work-items", payload);

            var applied = ThemedHtmlBuilder.ApplyViewState(html, "{\"status\":\"all\"}");

            Assert.IsTrue(applied.Contains("\"title\":\"" + ThemedHtmlBuilder.ViewStatePlaceholder + "\""), "The copy inside the payload is untouched");
            Assert.IsTrue(applied.Contains("var saved = {\"status\":\"all\"};"), "The nav script still gets the saved state");
        }

        [TestMethod]
        public void SanitizeViewState_AcceptsOnlySmallObjectsAndEscapesMarkup()
        {
            using var ok = System.Text.Json.JsonDocument.Parse("{\"status\":\"all\",\"editor\":\"</script><script>\"}");
            var json = ThemedHtmlBuilder.SanitizeViewState(ok.RootElement);
            Assert.IsNotNull(json);
            Assert.IsFalse(json!.Contains("<") || json.Contains(">"), "Markup characters must be escaped for an inline script");
            Assert.IsTrue(json.Contains("\"status\":\"all\""));

            using var notObject = System.Text.Json.JsonDocument.Parse("\"all\"");
            Assert.IsNull(ThemedHtmlBuilder.SanitizeViewState(notObject.RootElement));

            using var tooLarge = System.Text.Json.JsonDocument.Parse("{\"editor\":\"" + new string('x', 3000) + "\"}");
            Assert.IsNull(ThemedHtmlBuilder.SanitizeViewState(tooLarge.RootElement));
        }

        [TestMethod]
        public void Build_WorkItemsView_LoadsItsBundleAndPayload()
        {
            var html = ThemedHtmlBuilder.Build("work-items", "{\"data\":null,\"loading\":false}");
            Assert.IsTrue(html.Contains("src=\"https://copilot-tracker.local/work-items.js\""), "Should load the work-items bundle");
            Assert.IsTrue(html.Contains("window.__INITIAL_WORK_ITEMS__ = {\"data\":null,\"loading\":false};"), "Should inject the payload under the Work view's global");
            Assert.IsTrue(html.Contains("vs-btn-details"), "Should include the back button script");
        }

        [TestMethod]
        public void Build_NavScript_RunsBeforeTheBundle()
        {
            var html = ThemedHtmlBuilder.Build("details", "{}");
            var nav = html.IndexOf("__EXTENSION_POINT_BUTTONS__", System.StringComparison.Ordinal);
            var bundle = html.IndexOf("copilot-tracker.local/details.js", System.StringComparison.Ordinal);
            Assert.IsTrue(nav >= 0, "Details view should register the Work button");
            Assert.IsTrue(nav < bundle, "The button list must be set before the bundle reads it");
        }

        [TestMethod]
        public void ViewToGlobalKey_Unknown_FallsBackToDetails()
        {
            Assert.AreEqual("__INITIAL_DETAILS__", ThemedHtmlBuilder.ViewToGlobalKey("nonexistent"));
        }

        [TestMethod]
        public void ViewToGlobalKey_EmptyString_FallsBackToDetails()
        {
            Assert.AreEqual("__INITIAL_DETAILS__", ThemedHtmlBuilder.ViewToGlobalKey(""));
        }

        // ── BuildVsHideScript ──────────────────────────────────────────────

        [TestMethod]
        public void BuildVsHideScript_UsageView_ReturnsScript()
        {
            var result = ThemedHtmlBuilder.BuildVsHideScript("usage", "test-nonce");
            Assert.IsTrue(result.Contains("<script nonce=\"test-nonce\">"), "Usage view should return a script block");
            Assert.IsTrue(result.Contains("'section-repo-hygiene'"), "Should remove the repo hygiene section");
            Assert.IsTrue(result.Contains("'section-missed-potential'"), "Should remove the missed-potential section");
        }

        [TestMethod]
        public void BuildVsHideScript_UsageView_RemovesOnlyGitHubTabs()
        {
            var result = ThemedHtmlBuilder.BuildVsHideScript("usage", "test-nonce");
            Assert.IsTrue(result.Contains("var REMOVED_TABS = ['repos', 'agent'];"),
                "Only the Repository PRs and Cloud Agent tabs (GitHub sign-in) are removed");
            // The CLI payload carries the data for these, so they must stay visible.
            foreach (var tab in new[] { "insights", "sessions", "health" })
            {
                Assert.IsFalse(result.Contains("'" + tab + "'"), $"The {tab} tab must not be removed");
            }
        }

        /// <summary>
        /// The CLI payload has no 90-day session bucket; selecting it would leave the panel
        /// on "Loading…" because no host here answers loadRecentSessions.
        /// </summary>
        [TestMethod]
        public void BuildVsHideScript_UsageView_RemovesNinetyDaySessionsPeriod()
        {
            var result = ThemedHtmlBuilder.BuildVsHideScript("usage", "test-nonce");
            Assert.IsTrue(result.Contains("var REMOVED_SESSION_PERIODS = ['last90'];"));
            Assert.IsTrue(result.Contains("'#sessions-lookback option[value=\"' + period + '\"]'"),
                "Should target the option inside the Recent Sessions dropdown only");
            // Periods the payload does carry must stay selectable.
            foreach (var period in new[] { "last7", "last30", "currentMonth" })
            {
                Assert.IsFalse(result.Contains("'" + period + "'"), $"{period} has data and must stay");
            }
        }

        [TestMethod]
        public void BuildVsHideScript_UsageView_KeepsCustomizationFilesSection()
        {
            var result = ThemedHtmlBuilder.BuildVsHideScript("usage", "test-nonce");
            Assert.IsFalse(result.Contains("section-customization-files"), "The customization matrix has CLI data and stays");
            Assert.IsFalse(result.Contains("Copilot Customization Files"), "No heading-text matching: the title is localized");
        }

        [TestMethod]
        public void BuildVsHideScript_UsageView_HidesControlsOnlyVsCodeAnswers()
        {
            var result = ThemedHtmlBuilder.BuildVsHideScript("usage", "test-nonce");
            Assert.IsTrue(result.Contains(".insight-action-btn, .curation-file-btn, .server-memory-open-btn { display: none !important; }"),
                "Insight state/action buttons and open-file links post messages this host does not handle");
            Assert.IsFalse(result.Contains("session-title-link"),
                "Session titles stay clickable: openSessionFile reveals the file in Explorer");
        }

        [TestMethod]
        public void BuildVsHideScript_MaturityView_ReturnsScript()
        {
            var result = ThemedHtmlBuilder.BuildVsHideScript("maturity", "test-nonce");
            Assert.IsTrue(result.Contains("<script nonce=\"test-nonce\">"), "Maturity view should return a script block");
            Assert.IsTrue(result.Contains("GITHUB_MCP_DOCS"), "Should rewrite MCP links");
            Assert.IsTrue(result.Contains("docs.github.com"), "Should contain GitHub docs URL");
        }

        [TestMethod]
        public void BuildVsHideScript_DetailsView_ReturnsEmpty()
        {
            var result = ThemedHtmlBuilder.BuildVsHideScript("details", "test-nonce");
            Assert.AreEqual(string.Empty, result);
        }

        [TestMethod]
        public void BuildVsHideScript_ChartView_ReturnsEmpty()
        {
            var result = ThemedHtmlBuilder.BuildVsHideScript("chart", "test-nonce");
            Assert.AreEqual(string.Empty, result);
        }

        [TestMethod]
        public void BuildVsHideScript_EnvironmentalView_ReturnsEmpty()
        {
            var result = ThemedHtmlBuilder.BuildVsHideScript("environmental", "test-nonce");
            Assert.AreEqual(string.Empty, result);
        }

        // ── Build ──────────────────────────────────────────────────────────

        [TestMethod]
        public void Build_ReturnsValidHtmlDocument()
        {
            var html = ThemedHtmlBuilder.Build("details", "{}");
            Assert.IsTrue(html.Contains("<!DOCTYPE html>"), "Should start with DOCTYPE");
            Assert.IsTrue(html.Contains("<html lang=\"en\">"), "Should have html tag");
            Assert.IsTrue(html.Contains("</html>"), "Should close html tag");
        }

        [TestMethod]
        public void Build_ContainsContentSecurityPolicy()
        {
            var html = ThemedHtmlBuilder.Build("details", "{}");
            Assert.IsTrue(html.Contains("Content-Security-Policy"), "Should include CSP meta tag");
            Assert.IsTrue(html.Contains("copilot-tracker.local"), "Should reference virtual host");
        }

        [TestMethod]
        public void Build_InjectsStatsAsGlobalVariable()
        {
            var json = "{\"today\":{\"tokens\":100}}";
            var html = ThemedHtmlBuilder.Build("details", json);
            Assert.IsTrue(html.Contains("window.__INITIAL_DETAILS__"), "Should inject as global variable");
        }

        [TestMethod]
        public void Build_LoadsBundleScript()
        {
            var html = ThemedHtmlBuilder.Build("chart", "{}");
            Assert.IsTrue(html.Contains("https://copilot-tracker.local/chart.js"), "Should load chart bundle");
        }

        [TestMethod]
        public void Build_EscapesScriptTagInJson_XssPrevention()
        {
            // OWASP XSS defence: </script> in JSON must be escaped
            var maliciousJson = "{\"value\":\"</script><script>alert(1)</script>\"}";
            var html = ThemedHtmlBuilder.Build("details", maliciousJson);
            Assert.IsFalse(html.Contains("</script><script>alert"), "Should escape script tags in JSON");
            Assert.IsTrue(html.Contains("\\u003c"), "Should use unicode escapes for <");
            Assert.IsTrue(html.Contains("\\u003e"), "Should use unicode escapes for >");
        }

        [TestMethod]
        public void Build_EscapesAngleBracketsInJson()
        {
            var json = "{\"key\":\"<img src=x onerror=alert(1)>\"}";
            var html = ThemedHtmlBuilder.Build("details", json);
            Assert.IsFalse(html.Contains("<img src=x"), "Should not contain unescaped HTML in JSON");
        }

        [TestMethod]
        public void Build_ShowsDiagnosticsButton()
        {
            // Diagnostics is a supported view: its nav button must not be hidden in any view.
            foreach (var view in new[] { "details", "chart", "usage", "diagnostics", "environmental", "maturity" })
            {
                var html = ThemedHtmlBuilder.Build(view, "{}");
                Assert.IsFalse(html.Contains("#btn-diagnostics"), $"{view}: should not hide the diagnostics button");
            }
        }

        [TestMethod]
        public void Build_DiagnosticsView_LoadsBundleAndPayload()
        {
            var html = ThemedHtmlBuilder.Build("diagnostics", "{\"report\":\"r\"}");
            Assert.IsTrue(html.Contains("https://copilot-tracker.local/diagnostics.js"), "Should load the diagnostics bundle");
            Assert.IsTrue(html.Contains("window.__INITIAL_DIAGNOSTICS__ = {\"report\":\"r\"};"), "Should inject the payload");
        }

        [TestMethod]
        public void Build_DiagnosticsView_HidesControlsVisualStudioCannotActOn()
        {
            var html = ThemedHtmlBuilder.Build("diagnostics", "{}");
            foreach (var selector in ThemedHtmlBuilder.DiagnosticsHiddenSelectors)
            {
                Assert.IsTrue(html.Contains(selector), $"Should hide {selector}");
            }
            // Spot-check the ones whose messages the host deliberately ignores.
            foreach (var selector in new[] { "#btn-clear-cache", "#tab-github", "#tab-path-analyzer", ".view-formatted-link", ".group-tab[data-group=\"settings\"]" })
            {
                CollectionAssert.Contains(ThemedHtmlBuilder.DiagnosticsHiddenSelectors, selector);
            }
        }

        [TestMethod]
        public void Build_DiagnosticsView_KeepsSupportedControlsVisible()
        {
            // Copy report, open issue, the report/cache tabs and reveal links are handled by the host.
            var css = ThemedHtmlBuilder.BuildVsHideCss("diagnostics");
            foreach (var supported in new[] { "#btn-copy", "#btn-issue", "#tab-report", "#tab-cache", ".reveal-link", "data-tab=\"report\"" })
            {
                Assert.IsFalse(css.Contains(supported), $"Should not hide {supported}");
            }
        }

        [TestMethod]
        public void Build_DiagnosticsView_PostsSessionFilesLoaded()
        {
            // Without it the view treats its empty session list as "still loading".
            var html = ThemedHtmlBuilder.Build("diagnostics", "{}");
            Assert.IsTrue(html.Contains("command: 'sessionFilesLoaded'"), "Should end the session-files loading state");
            Assert.IsTrue(html.IndexOf("diagnostics.js", System.StringComparison.Ordinal)
                        < html.IndexOf("sessionFilesLoaded", System.StringComparison.Ordinal),
                "Must run after the bundle has registered its listener");
        }

        [TestMethod]
        public void BuildVsHideCss_OtherViews_Empty()
        {
            foreach (var view in new[] { "details", "chart", "usage", "environmental", "maturity", "fluency-level-viewer" })
            {
                Assert.AreEqual(string.Empty, ThemedHtmlBuilder.BuildVsHideCss(view), view);
                Assert.IsFalse(ThemedHtmlBuilder.Build(view, "{}").Contains("#tab-sessions"), $"{view}: diagnostics rules must not leak");
            }
        }

        [TestMethod]
        public void Build_HidesWrappedButton()
        {
            // The Details bundle renders it; Visual Studio does not ship the Wrapped view, so it would be a dead click.
            var html = ThemedHtmlBuilder.Build("details", "{}");
            Assert.IsTrue(html.Contains("#btn-wrapped { display: none !important; }"),
                "Should hide the Wrapped button");
        }

        [TestMethod]
        public void Build_Efficiency_InjectsPayloadAndLoadsItsBundle()
        {
            var html = ThemedHtmlBuilder.Build("efficiency", "{\"weekly\":[]}");
            Assert.IsTrue(html.Contains("window.__INITIAL_EFFICIENCY__ = {\"weekly\":[]};"),
                "Should expose the payload under the global the efficiency bundle reads");
            Assert.IsTrue(html.Contains("src=\"https://copilot-tracker.local/efficiency.js\""),
                "Should load the efficiency bundle");
        }

        [TestMethod]
        public void Build_WithoutInlinePayload_OmitsTheDataButStillLoadsTheBundle()
        {
            // The large-payload path: the host injects the data itself, so the page must not carry it.
            var html = ThemedHtmlBuilder.Build("efficiency", "{\"weekly\":[\"sentinel-row\"]}", inlinePayload: false);
            Assert.IsFalse(html.Contains("sentinel-row"), "Payload must not be inlined");
            Assert.IsFalse(html.Contains("window.__INITIAL_EFFICIENCY__ ="), "Global must not be assigned in the page");
            Assert.IsTrue(html.Contains("src=\"https://copilot-tracker.local/efficiency.js\""), "Should still load the bundle");
        }

        [TestMethod]
        public void BuildPayloadScript_AssignsTheViewGlobalAndEscapesAngleBrackets()
        {
            var script = ThemedHtmlBuilder.BuildPayloadScript("efficiency", "{\"k\":\"</script><b>\"}");
            Assert.IsTrue(script.StartsWith("window.__INITIAL_EFFICIENCY__ = {"), script);
            Assert.IsTrue(script.EndsWith("};"), script);
            Assert.IsFalse(script.Contains("<") || script.Contains(">"), "Angle brackets must be escaped");
            Assert.IsTrue(script.Contains("\\u003c/script\\u003e"), script);
        }

        [TestMethod]
        public void ExceedsInlineLimit_MeasuresUtf8Bytes()
        {
            Assert.IsFalse(ThemedHtmlBuilder.ExceedsInlineLimit(new string('a', ThemedHtmlBuilder.MaxInlineHtmlBytes)));
            Assert.IsTrue(ThemedHtmlBuilder.ExceedsInlineLimit(new string('a', ThemedHtmlBuilder.MaxInlineHtmlBytes + 1)));
            // Three bytes per character in UTF-8: under the limit by length, over it by size.
            Assert.IsTrue(ThemedHtmlBuilder.ExceedsInlineLimit(new string('\u20AC', ThemedHtmlBuilder.MaxInlineHtmlBytes / 2)));
        }

        [TestMethod]
        public void Build_LargePayload_FitsInlineLimitOnceThePayloadIsLeftOut()
        {
            var big = "{\"modelDaily\":\"" + new string('x', ThemedHtmlBuilder.MaxInlineHtmlBytes) + "\"}";
            Assert.IsTrue(ThemedHtmlBuilder.ExceedsInlineLimit(ThemedHtmlBuilder.Build("efficiency", big)));
            Assert.IsFalse(ThemedHtmlBuilder.ExceedsInlineLimit(ThemedHtmlBuilder.Build("efficiency", big, inlinePayload: false)));
        }

        [TestMethod]
        public void Build_HidesEfficiencyRepositoryPrsHint()
        {
            // The hint's button posts showUsageAnalysisRepoPrs, which needs GitHub sign-in and the
            // Repository PRs tab; neither exists in Visual Studio, so it would be a dead click.
            var html = ThemedHtmlBuilder.Build("efficiency", "{}");
            Assert.IsTrue(html.Contains("#btn-open-repo-prs, .value-hint { display: none !important; }"),
                "Should hide the Repository PRs hint on the Efficiency Value tab");
        }

        [TestMethod]
        public void Build_DoesNotHideEfficiencyButton()
        {
            // The view ships in Visual Studio, so its toolbar button must stay visible.
            var html = ThemedHtmlBuilder.Build("details", "{}");
            Assert.IsFalse(html.Contains("#btn-efficiency"), "Should not hide the Efficiency button");
        }

        [TestMethod]
        public void Build_DoesNotHideChartRepositorySplit()
        {
            // The CLI chart payload carries repositoryDatasets (per-solution sessions resolve the
            // solution folder's git remote), so the chart's "By Repository" split stays visible.
            var html = ThemedHtmlBuilder.Build("chart", "{}");
            Assert.IsFalse(html.Contains("#view-repository"), "Should not hide the legacy repository toggle id");
            Assert.IsFalse(html.Contains("#split-repository"), "Should not hide the By Repository split button");
        }

        [TestMethod]
        public void Build_ContainsErrorRelayScript()
        {
            var html = ThemedHtmlBuilder.Build("details", "{}");
            Assert.IsTrue(html.Contains("window.onerror"), "Should relay JS errors back to extension");
            Assert.IsTrue(html.Contains("onunhandledrejection"), "Should relay unhandled promise rejections");
        }

        [TestMethod]
        public void Build_UsageView_IncludesHideScript()
        {
            var html = ThemedHtmlBuilder.Build("usage", "{}");
            Assert.IsTrue(html.Contains("section-repo-hygiene"), "Usage view should include hide script");
        }

        [TestMethod]
        public void Build_MaturityView_IncludesMcpLinkRewrite()
        {
            var html = ThemedHtmlBuilder.Build("maturity", "{}");
            Assert.IsTrue(html.Contains("GITHUB_MCP_DOCS"), "Maturity view should rewrite MCP links");
        }

        [TestMethod]
        public void Build_DetailsView_NoExtraHideScript()
        {
            var html = ThemedHtmlBuilder.Build("details", "{}");
            Assert.IsFalse(html.Contains("section-repo-hygiene"), "Details view should have no extra hide script");
            Assert.IsFalse(html.Contains("GITHUB_MCP_DOCS"), "Details view should have no MCP link rewrite");
        }

        // ── BuildLoadingHtml ───────────────────────────────────────────────

        [TestMethod]
        public void BuildLoadingHtml_ReturnsValidHtml()
        {
            var html = ThemedHtmlBuilder.BuildLoadingHtml("details");
            Assert.IsTrue(html.Contains("<!DOCTYPE html>"));
            Assert.IsTrue(html.Contains("Loading Copilot usage data"));
        }

        [TestMethod]
        public void BuildLoadingHtml_ContainsSpinner()
        {
            var html = ThemedHtmlBuilder.BuildLoadingHtml("chart");
            Assert.IsTrue(html.Contains("spinner"), "Should have spinner CSS class");
            Assert.IsTrue(html.Contains("@keyframes spin"), "Should have spin animation");
        }

        [TestMethod]
        public void BuildLoadingHtml_HasStrictCsp()
        {
            var html = ThemedHtmlBuilder.BuildLoadingHtml("details");
            Assert.IsTrue(html.Contains("Content-Security-Policy"));
            Assert.IsTrue(html.Contains("default-src 'none'"), "Loading page should have strict CSP");
        }

        // ── BuildErrorHtml ─────────────────────────────────────────────────

        [TestMethod]
        public void BuildErrorHtml_ReturnsValidHtml()
        {
            var html = ThemedHtmlBuilder.BuildErrorHtml("Something went wrong");
            Assert.IsTrue(html.Contains("<!DOCTYPE html>"));
            Assert.IsTrue(html.Contains("Something went wrong"));
        }

        [TestMethod]
        public void BuildErrorHtml_HtmlEncodesMessage()
        {
            var html = ThemedHtmlBuilder.BuildErrorHtml("<script>alert('xss')</script>");
            Assert.IsFalse(html.Contains("<script>alert"), "Should HTML-encode the error message");
            Assert.IsTrue(html.Contains("&lt;script&gt;"), "Should contain encoded tags");
        }

        [TestMethod]
        public void BuildErrorHtml_ContainsErrorContainer()
        {
            var html = ThemedHtmlBuilder.BuildErrorHtml("test error");
            Assert.IsTrue(html.Contains("error-container"), "Should have error container div");
            Assert.IsTrue(html.Contains("Error loading Copilot usage data"), "Should have error title");
        }

        [TestMethod]
        public void BuildErrorHtml_HasStrictCsp()
        {
            var html = ThemedHtmlBuilder.BuildErrorHtml("test");
            Assert.IsTrue(html.Contains("Content-Security-Policy"));
            Assert.IsTrue(html.Contains("default-src 'none'"));
        }

        // ── Build theme CSS ────────────────────────────────────────────────

        [TestMethod]
        public void Build_ContainsThemeCssVariables()
        {
            var html = ThemedHtmlBuilder.Build("details", "{}");
            Assert.IsTrue(html.Contains("--vscode-editor-background"), "Should contain theme CSS variables");
            Assert.IsTrue(html.Contains("--vscode-editor-foreground"), "Should contain foreground variable");
            Assert.IsTrue(html.Contains("--vscode-button-background"), "Should contain button variable");
        }

        [TestMethod]
        public void Build_ContainsFallbackDarkThemeValues()
        {
            // When running outside VS, fallback values should be used
            var html = ThemedHtmlBuilder.Build("details", "{}");
            // The fallback "#1e1e1e" should appear in the theme CSS
            Assert.IsTrue(html.Contains(":root"), "Should contain CSS :root block");
        }
    }
}
