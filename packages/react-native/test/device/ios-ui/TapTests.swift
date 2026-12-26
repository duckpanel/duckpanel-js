import XCTest

final class TapTests: XCTestCase {
  @MainActor
  func testRageClick() {
    continueAfterFailure = false
    let app = XCUIApplication(bundleIdentifier: "dev.duckpanel.fixture")
    app.launchArguments = ["-scenario", "rageclick"]
    app.launch()

    for element in [app.descendants(matching: .any)["pay"].firstMatch, app.textFields.firstMatch] {
      XCTAssertTrue(element.waitForExistence(timeout: 20))
      element.tap(withNumberOfTaps: 5, numberOfTouches: 1)
    }
    sleep(3) // Allow the SDK to flush both bursts before XCTest closes the app.
  }
}
