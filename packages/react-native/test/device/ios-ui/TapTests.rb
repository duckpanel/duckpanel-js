# Use CocoaPods' xcodeproj to add the UI test after pod integration.
post_integrate do |installer|
  project = installer.aggregate_targets.first.user_project
  app = project.targets.find { |t| t.product_type == 'com.apple.product-type.application' }
  tests = project.new_target(:ui_test_bundle, 'TapTests', :ios, app.deployment_target)
  tests.add_dependency(app)
  tests.add_file_references([project.main_group.new_file('TapTests.swift')])
  tests.build_configurations.each do |config|
    config.build_settings.update(
      'TEST_TARGET_NAME' => app.name,
      'PRODUCT_NAME' => tests.name,
      'ONLY_ACTIVE_ARCH' => 'YES',
      'PRODUCT_BUNDLE_IDENTIFIER' => 'dev.duckpanel.fixture.TapTests',
      'GENERATE_INFOPLIST_FILE' => 'YES',
      'SWIFT_VERSION' => '5.0'
    )
  end
  project.save
  scheme = Xcodeproj::XCScheme.new
  scheme.add_build_target(tests)
  scheme.add_test_target(tests)
  scheme.save_as(project.path, tests.name, true)
end
