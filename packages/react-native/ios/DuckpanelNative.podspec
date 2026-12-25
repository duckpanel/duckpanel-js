require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

Pod::Spec.new do |s|
  s.name = 'DuckpanelNative'
  s.version = package['version']
  s.summary = package['description']
  s.homepage = package['homepage']
  s.author = package['author']
  s.license = package['license']
  s.source = { :git => package['repository']['url'] }
  s.platform = :ios, '15.1'
  s.swift_version = '5.9'
  s.static_framework = true
  s.source_files = '**/*.{swift,h,c,m}'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  s.dependency 'ExpoModulesCore'
end
