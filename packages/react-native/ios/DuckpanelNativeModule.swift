import ExpoModulesCore

public class DuckpanelNativeModule: Module {
  private var isStarted = false

  public func definition() -> ModuleDefinition {
    Name("DuckpanelNative")

    Function("version") { "1" }
    Function("started") { self.isStarted }
    Function("start") { (_: [String: Any]) in self.isStarted = true }
    Function("stop") { self.isStarted = false }
  }
}
