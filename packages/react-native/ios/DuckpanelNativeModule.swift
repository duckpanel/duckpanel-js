import ExpoModulesCore

public class DuckpanelNativeModule: Module {
  public func definition() -> ModuleDefinition {
    Name("DuckpanelNative")

    Function("version") { "1" }
    Function("start") { (_: [String: Any]) in }
    Function("stop") { }
  }
}
