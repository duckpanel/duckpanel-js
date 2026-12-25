import ExpoModulesCore
import Foundation

public class DuckpanelTestHooksModule: Module {
  public func definition() -> ModuleDefinition {
    Name("DuckpanelTestHooks")

    Function("blockFrameForTest") {
      DispatchQueue.main.async { Thread.sleep(forTimeInterval: 0.72) }
    }
  }
}
